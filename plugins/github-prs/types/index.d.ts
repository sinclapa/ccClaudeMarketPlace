export type Build = {
  /** repo@commit: a new commit is a new build. */
  id: string
  /** statusCheckRollup state: SUCCESS, FAILURE, ERROR, PENDING, EXPECTED. */
  state: string
  url: string
}

export type PullRequest = {
  number: number
  title: string
  url: string
  author: string
  isDraft: boolean
  repo: string
  build: Build | null
}

export type RepoView = {
  name: string
  defaultBranch: string | null
  branchBuild: Build | null
  prs: PullRequest[]
}

export type Snapshot = {
  fetchedAt: number
  error: string | null
  isLoading: boolean
  sections: RepoView[]
}

export type Collapsed = {
  /** The whole pane folded to its one-line summary. */
  isPane: boolean
  /** Names of the sections folded to their header. */
  sections: string[]
}

declare module 'claude-code' {
  interface PluginState {
    'github-prs': { snapshot: Shaped<Snapshot>; collapsed: Shaped<Collapsed> }
  }
}
