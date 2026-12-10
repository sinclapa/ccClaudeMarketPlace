import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Build, Collapsed, Failure, PullRequest, RepoView, Snapshot } from '../types'

const PANE = 'github-prs'
const TITLE = 'GitHub PRs'
const EMPTY: Snapshot = { fetchedAt: 0, error: null, isLoading: true, sections: [] }

// Bump the tag when Snapshot's fields change: a value an earlier version
// stored is then read as EMPTY instead of in the wrong shape.
const snapshot = atom({ plugin: 'github-prs', key: 'snapshot' } as const, EMPTY, {
  shape: 'snapshot-2',
})
const OPEN: Collapsed = { isPane: false, sections: [] }
const collapsed = atom({ plugin: 'github-prs', key: 'collapsed' } as const, OPEN, {
  shape: 'collapsed-1',
})
// Asked of the dock beside a fullscreen transcript (the right-hand side); the
// person's own drag wins. Folded, the pane asks for the narrowest dock and a
// short inline block.
const WIDE = 60
const NARROW = 24
const FOLDED_ROWS = 2

const PR_FRAGMENT = `
fragment PR on PullRequest {
  number title url isDraft
  author { login }
  repository { nameWithOwner }
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
}`

type RawPr = {
  number: number
  title: string
  url: string
  isDraft: boolean
  author: { login: string } | null
  repository: { nameWithOwner: string }
  commits: { nodes: { commit: { oid: string; statusCheckRollup: { state: string } | null } }[] }
}

type Glyph = { mark: string; color?: 'success' | 'error' | 'warning' | 'subtle' }
const GLYPH: Record<string, Glyph> = {
  SUCCESS: { mark: '✔', color: 'success' },
  FAILURE: { mark: '✘', color: 'error' },
  ERROR: { mark: '✘', color: 'error' },
  PENDING: { mark: '●', color: 'warning' },
  EXPECTED: { mark: '○', color: 'subtle' },
}
const isFailed = (state: string | undefined) => state === 'FAILURE' || state === 'ERROR'
// A check run's conclusion, or a status context's state, that fails the build.
const FAILED_CHECK = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED'])
// How much of a failure the pane shows under a PR.
const MAX_CHECKS = 3
const MAX_MESSAGES = 3

const CONTEXTS_QUERY = `
statusCheckRollup { contexts(first: 50) { nodes {
  __typename
  ... on CheckRun {
    name conclusion detailsUrl title
    checkSuite { workflowRun { workflow { name } } }
    annotations(first: 20) { nodes { message path annotationLevel location { start { line } } } }
  }
  ... on StatusContext { context state description targetUrl }
} } }`

type RawContext =
  | {
      __typename: 'CheckRun'
      name: string
      conclusion: string | null
      detailsUrl: string | null
      title: string | null
      checkSuite: { workflowRun: { workflow: { name: string } | null } | null } | null
      annotations: {
        nodes: { message: string; path: string; annotationLevel: string; location: { start: { line: number } } | null }[]
      } | null
    }
  | { __typename: 'StatusContext'; context: string; state: string; description: string | null; targetUrl: string | null }

type Config = { apiUrl: string; repos: string[]; pollMs: number; token: string }

let cfg: Config = { apiUrl: 'https://api.github.com', repos: [], pollMs: 60000, token: '' }
// Module state: starts over on a reload, which only means the next poll
// seeds the known build states again instead of alerting.
let known: Map<string, string> | null = null
let isPolling = false
let detectedRepo: string | null | undefined

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function cut(text: string, width: number): string {
  return text.length <= width ? text : `${text.slice(0, Math.max(1, width - 1))}…`
}

function ghHost(): string {
  const host = new URL(cfg.apiUrl).host
  return host === 'api.github.com' ? 'github.com' : host
}

function toPr(raw: RawPr): PullRequest {
  const commit = raw.commits.nodes[0]?.commit
  const repo = raw.repository.nameWithOwner
  return {
    number: raw.number,
    title: raw.title,
    url: raw.url,
    author: raw.author?.login ?? 'ghost',
    isDraft: raw.isDraft,
    repo,
    build: commit?.statusCheckRollup
      ? { id: `${repo}@${commit.oid}`, state: commit.statusCheckRollup.state, url: `${raw.url}/checks` }
      : null,
    failures: [],
  }
}

async function run($: EngineInterface, argv: string[]): Promise<string | undefined> {
  try {
    const got = await $.process.run(argv)
    const out = got.stdout.trim()
    return got.exitCode === 0 && out ? out : undefined
  } catch {
    return undefined // gh not installed or not on PATH
  }
}

async function token($: EngineInterface): Promise<string | undefined> {
  if (cfg.token) return cfg.token
  return (
    (await $.env.get('GH_TOKEN')) ||
    (await $.env.get('GITHUB_TOKEN')) ||
    (await run($, ['gh', 'auth', 'token', '--hostname', ghHost()]))
  )
}

async function repos($: EngineInterface): Promise<string[]> {
  if (cfg.repos.length > 0) return cfg.repos
  if (detectedRepo === undefined) {
    detectedRepo =
      (await run($, ['gh', 'repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'])) ?? null
  }
  return detectedRepo ? [detectedRepo] : []
}

async function graphql(
  $: EngineInterface,
  auth: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<Record<string, any>> {
  const res = await $.http.fetch(`${cfg.apiUrl.replace(/\/+$/, '')}/graphql`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `bearer ${auth}`,
      'user-agent': 'claude-code-github-prs',
    },
    body: JSON.stringify({ query, variables }),
    timeoutMs: 20000,
  })
  if (res.status === 401) throw new Error('GitHub rejected the token (401). Run `gh auth login` again.')
  if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`)
  const body = JSON.parse(res.text) as { data?: Record<string, any>; errors?: { message: string }[] }
  if (body.errors?.length && !body.data) throw new Error(body.errors[0]?.message ?? 'GitHub GraphQL error')
  return body.data ?? {}
}

async function loadRepos($: EngineInterface, auth: string, names: string[]): Promise<RepoView[]> {
  const decls = names.map((_, i) => `$o${i}: String!, $n${i}: String!`).join(', ')
  const fields = names
    .map(
      (_, i) => `r${i}: repository(owner: $o${i}, name: $n${i}) {
        nameWithOwner url
        defaultBranchRef { name target { ... on Commit { oid statusCheckRollup { state } } } }
        pullRequests(states: OPEN, first: 20, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ...PR } }
      }`,
    )
    .join('\n')
  const vars: Record<string, string> = {}
  names.forEach((name, i) => {
    const [owner = '', repo = ''] = name.split('/')
    vars[`o${i}`] = owner
    vars[`n${i}`] = repo
  })
  const data = await graphql($, auth, `query(${decls}) { ${fields} }\n${PR_FRAGMENT}`, vars)

  return names.map((name, i) => {
    const r = data[`r${i}`]
    if (!r) return { name: `${name} (not found or no access)`, defaultBranch: null, branchBuild: null, prs: [] }
    const head = r.defaultBranchRef
    const rollup = head?.target?.statusCheckRollup
    return {
      name: r.nameWithOwner,
      defaultBranch: head?.name ?? null,
      branchBuild: rollup
        ? { id: `${r.nameWithOwner}@${head.target.oid}`, state: rollup.state, url: `${r.url}/commit/${head.target.oid}` }
        : null,
      prs: (r.pullRequests?.nodes ?? []).map(toPr),
    }
  })
}

async function loadMine($: EngineInterface, auth: string): Promise<RepoView[]> {
  const data = await graphql(
    $,
    auth,
    `query {
      mine: search(query: "is:open is:pr author:@me archived:false sort:updated-desc", type: ISSUE, first: 20) { nodes { ...PR } }
      review: search(query: "is:open is:pr review-requested:@me archived:false sort:updated-desc", type: ISSUE, first: 20) { nodes { ...PR } }
    }\n${PR_FRAGMENT}`,
    {},
  )
  const section = (name: string, nodes: RawPr[] | undefined): RepoView => ({
    name,
    defaultBranch: null,
    branchBuild: null,
    prs: (nodes ?? []).filter(n => n && n.number).map(toPr),
  })
  return [section('Authored by me', data.mine?.nodes), section('Awaiting my review', data.review?.nodes)]
}

const firstLine = (text: string | null | undefined) => (text ?? '').split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? ''

function toFailure(c: RawContext, prUrl: string): Failure | null {
  if (c.__typename === 'StatusContext') {
    if (!FAILED_CHECK.has(c.state)) return null
    const line = firstLine(c.description)
    return { name: c.context, url: c.targetUrl ?? `${prUrl}/checks`, messages: line ? [line] : [] }
  }
  if (!c.conclusion || !FAILED_CHECK.has(c.conclusion)) return null
  const workflow = c.checkSuite?.workflowRun?.workflow?.name
  const messages = (c.annotations?.nodes ?? [])
    .filter(a => a.annotationLevel === 'FAILURE')
    .map(a => {
      const text = firstLine(a.message)
      // Actions files its own "Process completed with exit code 1" under .github.
      if (!a.path || a.path.startsWith('.github')) return text
      return `${a.path}${a.location ? `:${a.location.start.line}` : ''} ${text}`
    })
    .filter(Boolean)
  const title = firstLine(c.title)
  return {
    name: workflow ? `${workflow} / ${c.name}` : c.name,
    url: c.detailsUrl ?? `${prUrl}/checks`,
    messages: messages.length > 0 ? [...new Set(messages)] : title ? [title] : [],
  }
}

// Asks for the failed checks of each PR whose build failed, in one query, and
// fills in their failures. A refusal (a token without checks access, say)
// leaves them empty rather than failing the poll.
async function loadFailures($: EngineInterface, auth: string, sections: RepoView[]): Promise<RepoView[]> {
  const failing = new Map<string, PullRequest>()
  for (const s of sections) {
    for (const pr of s.prs) if (isFailed(pr.build?.state)) failing.set(`${pr.repo}#${pr.number}`, pr)
  }
  if (failing.size === 0) return sections

  const prs = [...failing.values()]
  const decls = prs.map((_, i) => `$o${i}: String!, $n${i}: String!, $p${i}: Int!`).join(', ')
  const fields = prs
    .map(
      (_, i) => `f${i}: repository(owner: $o${i}, name: $n${i}) {
        pullRequest(number: $p${i}) { commits(last: 1) { nodes { commit { ${CONTEXTS_QUERY} } } } }
      }`,
    )
    .join('\n')
  const vars: Record<string, string | number> = {}
  prs.forEach((pr, i) => {
    const [owner = '', repo = ''] = pr.repo.split('/')
    vars[`o${i}`] = owner
    vars[`n${i}`] = repo
    vars[`p${i}`] = pr.number
  })

  let data: Record<string, any>
  try {
    data = await graphql($, auth, `query(${decls}) { ${fields} }`, vars)
  } catch {
    return sections
  }
  const found = new Map<string, Failure[]>()
  prs.forEach((pr, i) => {
    const nodes: RawContext[] =
      data[`f${i}`]?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []
    found.set(
      `${pr.repo}#${pr.number}`,
      nodes.flatMap(c => (c ? (toFailure(c, pr.url) ?? []) : [])),
    )
  })
  return sections.map(s => ({
    ...s,
    prs: s.prs.map(pr => ({ ...pr, failures: found.get(`${pr.repo}#${pr.number}`) ?? [] })),
  }))
}

function alertFailures($: EngineInterface, sections: RepoView[]) {
  const seen = new Map<string, { state: string; label: string }>()
  for (const s of sections) {
    if (s.branchBuild) seen.set(s.branchBuild.id, { state: s.branchBuild.state, label: `${s.name} @ ${s.defaultBranch}` })
    for (const pr of s.prs) {
      if (pr.build) seen.set(pr.build.id, { state: pr.build.state, label: `${pr.repo}#${pr.number} ${pr.title}` })
    }
  }

  const previous = known
  known = new Map([...seen].map(([id, b]) => [id, b.state]))
  if (previous === null) return // first poll: seed silently

  const failed = [...seen]
    .filter(([id, b]) => isFailed(b.state) && !isFailed(previous.get(id)))
    .map(([, b]) => b.label)
  if (failed.length === 0) return

  const text = failed.length === 1 ? `Build failed: ${failed[0]}` : `${failed.length} builds failed: ${failed.join('; ')}`
  $.ui.toast(text, { timeoutMs: 15000 })
  void $.ui.notify(text, { title: 'GitHub build failed' }).catch(() => undefined)
}

function summarise($: EngineInterface, sections: RepoView[]) {
  const ids = new Set<string>()
  let failing = 0
  for (const s of sections) {
    for (const pr of s.prs) {
      const id = `${pr.repo}#${pr.number}`
      if (ids.has(id)) continue
      ids.add(id)
      if (isFailed(pr.build?.state)) failing += 1
    }
    if (isFailed(s.branchBuild?.state)) failing += 1
  }
  $.ui.status(`GitHub: ${ids.size} open PRs${failing ? ` · ${failing} failing` : ''}`)
}

async function poll($: EngineInterface) {
  if (isPolling) return
  isPolling = true
  try {
    await update($, snapshot, s => ({ ...s, isLoading: true }))
    const auth = await token($)
    if (!auth) {
      await update($, snapshot, () => ({
        ...EMPTY,
        isLoading: false,
        error: 'No token. Run `gh auth login` in a terminal, or set GH_TOKEN.',
      }))
      return
    }
    const names = await repos($)
    const listed = names.length > 0 ? await loadRepos($, auth, names) : await loadMine($, auth)
    const sections = await loadFailures($, auth, listed)
    alertFailures($, sections)
    summarise($, sections)
    await update($, snapshot, () => ({ fetchedAt: Date.now(), error: null, isLoading: false, sections }))
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await update($, snapshot, s => ({ ...s, isLoading: false, error: message }))
  } finally {
    isPolling = false
  }
}

async function openPane($: EngineInterface, isFolded: boolean, focus?: true) {
  return $.ui.open({
    id: PANE,
    title: TITLE,
    columns: isFolded ? NARROW : WIDE,
    ...(isFolded ? { rows: FOLDED_ROWS } : {}),
    ...(focus ? { focus } : {}),
  })
}

async function togglePane($: EngineInterface) {
  const next = await update($, collapsed, c => ({ ...c, isPane: !c.isPane }))
  await openPane($, next.isPane)
}

async function toggleSection($: EngineInterface, name: string) {
  await update($, collapsed, c => ({
    ...c,
    sections: c.sections.includes(name) ? c.sections.filter(n => n !== name) : [...c.sections, name],
  }))
}

function counts(s: RepoView): { prs: number; failing: number } {
  return { prs: s.prs.length, failing: s.prs.filter(pr => isFailed(pr.build?.state)).length }
}

export const register: Register = (on, options) => {
  cfg = {
    apiUrl: str(options.apiUrl, 'https://api.github.com') || 'https://api.github.com',
    repos: str(options.repos, '')
      .split(',')
      .map(r => r.trim())
      .filter(r => /^[^/\s]+\/[^/\s]+$/.test(r)),
    pollMs: Math.max(15, Number(options.pollSeconds) || 60) * 1000,
    token: str(options.token, '').trim(),
  }

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'prs',
      description: 'Show open GitHub pull requests and build state, and refresh them',
    })
    void read($, collapsed).then(c => openPane($, c.isPane))
    void poll($)
    $.clock.every(cfg.pollMs, () => void poll($))

    return next(e)
  })

  on('command.run', { command: 'prs' }, async ($, e) => {
    const c = await update($, collapsed, c => ({ ...c, isPane: false }))
    await openPane($, c.isPane, true)
    void poll($)

    return {
      text: e.presentation.isFullscreen
        ? 'GitHub PRs pane opened on the right; refreshing.'
        : 'GitHub PRs pane opened above the prompt. To dock it on the right, run /tui fullscreen.',
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Link } = $.ui.resolve(e)
    const snap = await read($, snapshot)
    const fold = await read($, collapsed)
    const width = Math.max(20, e.props.bodyColumns)
    const isMine = snap.sections.some(s => s.defaultBranch === null)

    const status = (b: Build | null) => {
      if (!b) return <Text dimColor>·</Text>
      const g = GLYPH[b.state] ?? { mark: '?', color: 'subtle' as const }
      return <Text color={g.color}>{g.mark}</Text>
    }

    // Under a failed PR: each failed check, a link to its log, and its error lines.
    const failures = (pr: PullRequest) => {
      if (!isFailed(pr.build?.state) || pr.failures.length === 0) return null
      const shown = pr.failures.slice(0, MAX_CHECKS)
      const more = pr.failures.length - shown.length
      return (
        <Box flexDirection="column">
          {shown.map(f => (
            <Box flexDirection="column">
              <Box>
                <Text color="error">{'      ✘ '}</Text>
                <Link href={f.url} label={cut(f.name, width - 8)} />
              </Box>
              {f.messages.slice(0, MAX_MESSAGES).map(m => (
                <Text dimColor>{`        ${cut(m, width - 8)}`}</Text>
              ))}
              {f.messages.length > MAX_MESSAGES && (
                <Text dimColor>{`        +${f.messages.length - MAX_MESSAGES} more`}</Text>
              )}
            </Box>
          ))}
          {more > 0 && <Text dimColor>{`      +${more} more failed checks`}</Text>}
        </Box>
      )
    }

    const total = snap.sections.reduce(
      (sum, s) => {
        const c = counts(s)
        return { prs: sum.prs + c.prs, failing: sum.failing + c.failing + (isFailed(s.branchBuild?.state) ? 1 : 0) }
      },
      { prs: 0, failing: 0 },
    )
    const summary = (
      <Text>
        {total.prs} PRs
        {total.failing > 0 ? <Text color="error"> · {total.failing} failing</Text> : <Text dimColor> · all green</Text>}
      </Text>
    )
    const header = (
      <Box>
        <Button key="fold" plain hotkey="c" label={fold.isPane ? 'Expand' : 'Collapse'} onPress={() => togglePane($)}>
          {fold.isPane ? '▸ ' : '▾ '}
          {summary}
        </Button>
        {!fold.isPane && (
          <Text dimColor>
            {'  '}
            {snap.isLoading ? 'refreshing…' : snap.fetchedAt ? new Date(snap.fetchedAt).toLocaleTimeString() : ''}{' '}
          </Text>
        )}
        {!fold.isPane && <Button key="refresh" label="Refresh" hotkey="r" onPress={() => poll($)} />}
      </Box>
    )

    if (fold.isPane) {
      return (
        <Box flexDirection="column">
          {header}
          {snap.error && <Text color="error">{cut(snap.error, width)}</Text>}
        </Box>
      )
    }

    const isInline = e.props.placement === 'inline' && e.viewport?.isFullscreen === false

    return (
      <Box flexDirection="column">
        {header}
        {isInline && <Text dimColor>Run /tui fullscreen to dock this on the right.</Text>}
        {snap.error && <Text color="error">{snap.error}</Text>}
        <Box flexDirection="column" overflowY="scroll">
          {snap.sections.map(s => {
            const isOpen = !fold.sections.includes(s.name)
            const c = counts(s)
            return (
              <Box flexDirection="column" marginTop={1}>
                <Button key={`sec:${s.name}`} plain label={s.name} onPress={() => toggleSection($, s.name)}>
                  {isOpen ? '▾ ' : '▸ '}
                  <Text bold>{cut(s.name, width - 26)}</Text>
                  {s.defaultBranch ? `  ${s.defaultBranch} ` : ''}
                  {s.defaultBranch ? status(s.branchBuild) : ''}
                  {isOpen ? '' : <Text dimColor>{`  ${c.prs} PRs${c.failing ? `, ${c.failing} failing` : ''}`}</Text>}
                </Button>
                {isOpen && s.prs.length === 0 && <Text dimColor>  No open pull requests.</Text>}
                {isOpen &&
                  s.prs.map(pr => (
                    <Box flexDirection="column">
                      <Box>
                        <Text>  </Text>
                        {status(pr.build)}
                        <Text> </Text>
                        <Link href={pr.url} label={`#${pr.number}`} />
                        <Text dimColor={pr.isDraft}>
                          {' '}
                          {cut(
                            `${pr.isDraft ? '[draft] ' : ''}${pr.title}`,
                            Math.max(10, width - 16 - String(pr.number).length - pr.author.length),
                          )}
                        </Text>
                        <Text dimColor>
                          {' '}@{pr.author}
                          {isMine ? ` · ${pr.repo.split('/').pop()}` : ''}
                        </Text>
                      </Box>
                      {failures(pr)}
                    </Box>
                  ))}
              </Box>
            )
          })}
        </Box>
      </Box>
    )
  })
}
