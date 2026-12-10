export type Build = {
  /** repo@commit: a new commit is a new build. */
  id: string
  /** statusCheckRollup state: SUCCESS, FAILURE, ERROR, PENDING, EXPECTED. */
  state: string
  url: string
}

/** One failed check on a PR's head commit, with its error lines. */
export type Failure = {
  /** "Workflow / job" for an Actions run, else the check or status name. */
  name: string
  url: string
  /** Failure annotations, else the check's own title: one line each. */
  messages: string[]
}

export type PullRequest = {
  number: number
  title: string
  url: string
  author: string
  isDraft: boolean
  repo: string
  build: Build | null
  /** Filled only while the build is failed. */
  failures: Failure[]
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
