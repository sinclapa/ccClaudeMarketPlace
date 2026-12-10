import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'github-prs',
  component: 'Pane',
  requestId: 'github-prs',
  props: {
    title: 'GitHub PRs',
    isFocused: false,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

function pr(number: number, state: string | null, oid = `c${number}`) {
  return {
    number,
    title: `Change ${number}`,
    url: `https://github.com/acme/app/pull/${number}`,
    isDraft: false,
    author: { login: 'dev' },
    repository: { nameWithOwner: 'acme/app' },
    commits: { nodes: [{ commit: { oid, statusCheckRollup: state ? { state } : null } }] },
  }
}

function ok(data: unknown) {
  return {
    value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ data }) },
  }
}

function proc(stdout: string, exitCode = 0) {
  return { value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
}

test('lists the repo PRs and pops up when a build turns to failed', async ($, on) => {
  let state = 'PENDING'
  let auth = ''
  const toasts: string[] = []
  const notes: string[] = []
  on('env.get', () => ({ value: undefined }))
  on('process.run', (_, e) =>
    e.argv[1] === 'auth' ? proc('gho_from_gh\n') : proc('acme/app\n'),
  )
  on('http.fetch', (_, e) => {
    auth = e.init?.headers?.authorization ?? ''
    return ok({
      r0: {
        nameWithOwner: 'acme/app',
        url: 'https://github.com/acme/app',
        defaultBranchRef: { name: 'main', target: { oid: 'm1', statusCheckRollup: { state: 'SUCCESS' } } },
        pullRequests: { nodes: [pr(7, state), pr(8, null)] },
      },
    })
  })
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', (_, e) => {
    notes.push(e.text)
    return { value: { isSent: true, channel: 'terminal_bell' } }
  })
  on('ui.status', () => ({ value: undefined }))

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'refresh' })
    expect((await ui.find({ type: 'Text', text: /Change 7/ }))?.text).toContain('Change 7')
    expect((await ui.find({ type: 'Button', key: 'sec:acme/app' }))?.text).toContain('main')
    await ui.unmount()
  }
  expect(auth).toBe('bearer gho_from_gh')
  expect(toasts).toEqual([])

  state = 'FAILURE'
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'refresh' })
  expect(toasts).toEqual(['Build failed: acme/app#7 Change 7'])
  expect(notes).toEqual(['Build failed: acme/app#7 Change 7'])

  // Still failed on the next poll: no second popup.
  await ui.press({ key: 'refresh' })
  expect(toasts.length).toBe(1)
  await ui.unmount()
})

test('says how to sign in when there is no token', async ($, on) => {
  on('env.get', () => ({ value: undefined }))
  on('process.run', () => proc('', 1))
  on('ui.status', () => ({ value: undefined }))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'refresh' })
  expect((await ui.find({ type: 'Text', text: /No token/ }))?.text).toContain('gh auth login')
  await ui.unmount()
})

test('the pane and each repo collapse and expand', async ($, on) => {
  const opens: { columns?: number; rows?: number }[] = []
  on('env.get', () => ({ value: 'gho_env' }))
  on('process.run', () => proc('acme/app\n'))
  on('http.fetch', () =>
    ok({
      r0: {
        nameWithOwner: 'acme/app',
        url: 'https://github.com/acme/app',
        defaultBranchRef: { name: 'main', target: { oid: 'm1', statusCheckRollup: { state: 'SUCCESS' } } },
        pullRequests: { nodes: [pr(7, 'FAILURE')] },
      },
    }),
  )
  on('ui.status', () => ({ value: undefined }))
  on('ui.open', (_, e) => {
    opens.push({ columns: e.columns, rows: e.rows })
    return { value: { isPlaced: true } }
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    await ui.press({ key: 'refresh' })
    expect(await ui.find({ type: 'Text', text: /Change 7/ })).toBeDefined()

    // Fold one repo: its PR rows go, its header says what is folded.
    await ui.press({ key: 'sec:acme/app' })
    expect(await ui.find({ type: 'Text', text: /Change 7/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /1 PRs, 1 failing/ })).toBeDefined()
    await ui.press({ key: 'sec:acme/app' })
    expect(await ui.find({ type: 'Text', text: /Change 7/ })).toBeDefined()

    // Fold the whole pane to its summary and ask for the narrow dock.
    await ui.press({ key: 'fold' })
    expect(await ui.find({ type: 'Text', text: /Change 7/ })).toBeUndefined()
    expect(await ui.find({ type: 'Button', key: 'refresh' })).toBeUndefined()
    expect(opens.at(-1)).toEqual({ columns: 24, rows: 2 })
    await ui.press({ key: 'fold' })
    expect(await ui.find({ type: 'Text', text: /Change 7/ })).toBeDefined()
    expect(opens.at(-1)?.columns).toBe(60)
    await ui.unmount()
  }
})
