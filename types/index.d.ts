export type Meter = { kind: string; percent: number; resetsAt?: string }

/** The working-copy commit (@) of the session's jj workspace. */
export type WorkingCopy = {
  workspace: string
  /** The change ID's shortest unique prefix, and the rest of its first eight characters. */
  changePrefix: string
  changeRest: string
  /** The local bookmarks on the nearest commit at or below @ that has any. */
  bookmarks: string[]
  /** Whether @ has conflicts, as of jj's last snapshot. */
  conflict: boolean
}

export type Repo = {
  name: string
  branch: string
  worktree: string | null
  /** Set in a jj repository when jj is installed: the row shows it in place of the branch. */
  workingCopy: WorkingCopy | null
  staged: number
  modified: number
  /** Files @ adds, in a jj repository; git's untracked files count here, since jj tracks new files. */
  added: number
  /** Files @ deletes, in a jj repository. */
  deleted: number
  untracked: number
  conflicted: number
  ahead: number
  behind: number
}

export type Usage = {
  contextPercent: number | null
  contextTokens: number | null
  contextWindow: number | null
  meters: Meter[]
  agents: number
  repo: Repo | null
  now: number
}

declare module 'claude-code' {
  interface PluginState {
    'usage-line': { usage: Shaped<Usage> }
  }
}
