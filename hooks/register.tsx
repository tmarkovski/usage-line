import { atom, read, update } from 'claude-code'
import type { AgentStatus, EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { Meter, Repo, Usage, WorkingCopy } from '../types'

const TICK_MS = 60_000

const EMPTY: Usage = {
  contextPercent: null,
  contextTokens: null,
  contextWindow: null,
  meters: [],
  agents: 0,
  repo: null,
  now: 0,
}

// The tag changes whenever Usage's shape does, so a reload reads what older code stored as EMPTY.
const usage = atom({ plugin: 'usage-line', key: 'usage' } as const, EMPTY, { shape: 'jj-1' })

const pad = (n: number) => String(n).padStart(2, '0')

const tokens = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
    : n >= 1_000
      ? `${Math.round(n / 1_000)}k`
      : String(n)

const span = (ms: number) => {
  const minutes = Math.floor(ms / 60_000)
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days >= 1) return `${days}d${hours % 24}h`
  if (hours >= 1) return `${hours}h${pad(minutes % 60)}m`
  return `${minutes}m`
}

const timeLeft = (resetsAt: string | undefined, now: number) => {
  if (resetsAt === undefined) return ''
  const ms = Date.parse(resetsAt) - now
  if (!Number.isFinite(ms) || ms <= 0) return 'now'
  return span(ms)
}

const WINDOWS: Record<string, string> = { five_hour: '5-hour', seven_day: '7-day' }

/**
 * `five_hour` reads "5-hour limit", `seven_day` "7-day limit", `spend_limit`
 * "spend limit", and a kind the engine adds, such as a model's own window,
 * keeps its name: `seven_day_fable` reads "Fable 7-day limit".
 */
const labelOf = (kind: string) => {
  if (kind === 'spend_limit') return 'spend limit'
  const match = /^(five_hour|seven_day)_?(.*)$/.exec(kind)
  const window = match === null ? undefined : WINDOWS[match[1] ?? '']
  const rest = (match === null ? kind : (match[2] ?? '')).replace(/_/g, ' ').trim()
  const name = rest.replace(/\b\w/g, c => c.toUpperCase())
  return [name, window, 'limit'].filter(part => part !== undefined && part !== '').join(' ')
}

const BASES = ['five_hour', 'seven_day']

/** A model's own window under a base window: `seven_day_fable` under `seven_day`. */
const baseOf = (kind: string) => BASES.find(base => kind.startsWith(`${base}_`))

/** The model's name in a window kind: `seven_day_fable` reads "Fable". */
const nameOf = (kind: string, base: string) =>
  kind
    .slice(base.length + 1)
    .replace(/_/g, ' ')
    .trim()
    .replace(/\b\w/g, c => c.toUpperCase())

const glyphOf = (kind: string) => {
  if (kind === 'five_hour') return '◷'
  if (kind === 'seven_day') return '▦'
  if (kind === 'spend_limit') return '$'
  return '✦'
}

const toneOf = (percent: number) =>
  percent >= 90 ? 'error' : percent >= 70 ? 'warning' : 'success'

const toMeter = (limit: SessionRateLimit): Meter => ({
  kind: limit.kind,
  percent: Math.round(limit.percentUsed),
  resetsAt: limit.resetsAt,
})

const RUNNING = new Set<AgentStatus>(['pending', 'running', 'waiting'])

/** A read that may be refused on some host answers null rather than failing the whole refresh. */
const attempt = async <T,>(read: () => Promise<T>): Promise<T | null> => {
  try {
    return await read()
  } catch {
    return null
  }
}

/** The context window and the rate-limit windows, as the engine measured them. */
const refreshFigures = async (
  $: EngineInterface,
  figures: { context: { percent?: number; tokens?: number; window: number }; rateLimits: SessionRateLimit[] },
) => {
  const now = await $.clock.now()
  await update($, usage, u => ({
    ...u,
    contextPercent: figures.context.percent ?? null,
    contextTokens: figures.context.tokens ?? null,
    contextWindow: figures.context.window,
    meters: figures.rateLimits.map(toMeter),
    now,
  }))
}

/** How many agents are running. */
const refreshAgents = async ($: EngineInterface) => {
  const agents = await attempt(() => $.agent.list())
  if (agents === null) return
  const running = agents.filter(a => RUNNING.has(a.status)).length
  await update($, usage, u => ({ ...u, agents: running }))
}

const git = async ($: EngineInterface, cwd: string, args: string[]) => {
  const ran = await $.process.run(['git', ...args], { cwd, timeoutMs: 5_000 })
  return ran.exitCode === 0 ? ran.stdout : null
}

/** `owner/name` from a remote URL, ssh or https, with or without `.git`; null when it has no two segments. */
const ownerAndName = (remote: string | null) => {
  if (remote === null) return null
  const path = remote.replace(/^[a-z+]+:\/\/[^/]+\//i, '').replace(/^[^@]+@[^:]+:/, '')
  const parts = path.replace(/\.git\/?$/, '').split('/').filter(part => part !== '')
  return parts.length >= 2 ? parts.slice(-2).join('/') : null
}

const base = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? path

const blank = (name: string): Repo => ({
  name,
  branch: '',
  worktree: null,
  workingCopy: null,
  staged: 0,
  modified: 0,
  added: 0,
  deleted: 0,
  untracked: 0,
  conflicted: 0,
  ahead: 0,
  behind: 0,
})

/**
 * jj without a snapshot: it reads the working copy as jj last recorded it, so
 * a refresh adds no operation to the op log and never waits on jj's lock.
 * Null when jj isn't installed, the folder isn't in a jj repository, or it fails.
 */
const jj = async ($: EngineInterface, cwd: string, args: string[]) => {
  const ran = await attempt(() =>
    $.process.run(['jj', '--ignore-working-copy', '--no-pager', '--color', 'never', ...args], { cwd, timeoutMs: 5_000 }),
  )
  return ran !== null && ran.exitCode === 0 ? ran.stdout : null
}

/**
 * A line for @: its workspaces, its change ID's shortest prefix and the rest
 * of its first eight characters, whether it has conflicts, and how it changes
 * each file. Then a line for the nearest commit at or below @ with local
 * bookmarks, which is @ itself when it has some.
 */
const WORKING_COPY_TEMPLATE = [
  'if(current_working_copy, "@\\t"',
  ' ++ working_copies.map(|w| w.name()).join(",") ++ "\\t"',
  ' ++ change_id.shortest(8).prefix() ++ "\\t" ++ change_id.shortest(8).rest() ++ "\\t"',
  ' ++ if(conflict, "conflict") ++ "\\t"',
  ' ++ diff.files().map(|f| f.status()).join(",") ++ "\\n")',
  ' ++ if(local_bookmarks, "b\\t" ++ local_bookmarks.map(|b| b.name()).join(",") ++ "\\n")',
].join('')

type Snapshot = { workingCopy: WorkingCopy; files: string[] }

/** The session's jj working copy, from one `jj log`; null outside a jj repository or without jj. */
const readWorkingCopy = async ($: EngineInterface, cwd: string): Promise<Snapshot | null> => {
  const out = await jj($, cwd, ['log', '--no-graph', '-r', '@ | heads(::@ & bookmarks())', '-T', WORKING_COPY_TEMPLATE])
  if (out === null) return null
  let found: Snapshot | null = null
  let bookmarks: string[] | null = null
  for (const line of out.split('\n')) {
    const [kind, f1 = '', f2 = '', f3 = '', f4 = '', f5 = ''] = line.split('\t')
    if (kind === '@') {
      found = {
        workingCopy: { workspace: f1, changePrefix: f2, changeRest: f3, bookmarks: [], conflict: f4 !== '' },
        files: f5 === '' ? [] : f5.split(','),
      }
    } else if (kind === 'b' && bookmarks === null) bookmarks = f1.split(',')
  }
  if (found === null) return null
  return { ...found, workingCopy: { ...found.workingCopy, bookmarks: bookmarks ?? [] } }
}

/**
 * The jj workspace's working copy and what it changes. Where git's top level
 * is the workspace's root (a colocated repository), git's HEAD is @'s parent
 * and `git status` lists @'s changes as they stand now; anywhere else, such
 * as a workspace with no git checkout of its own, the counts are jj's from its
 * last snapshot.
 */
const readJJ = async ($: EngineInterface, cwd: string, name: string, snapshot: Snapshot): Promise<Repo> => {
  const repo = blank(name)
  repo.workingCopy = snapshot.workingCopy
  const root = await jj($, cwd, ['workspace', 'root'])
  const top = await attempt(() => git($, cwd, ['rev-parse', '--show-toplevel']))
  const isColocated = root !== null && top !== null && root.trim() === top.trim()
  const status = isColocated ? await attempt(() => git($, cwd, ['status', '--porcelain=v2', '--untracked-files=normal'])) : null
  if (status !== null) {
    for (const line of status.split('\n')) {
      if (line.startsWith('1 ') || line.startsWith('2 ')) {
        const xy = line.slice(2, 4)
        if (xy.includes('D')) repo.deleted += 1
        else if (xy.includes('A')) repo.added += 1
        else repo.modified += 1
      } else if (line.startsWith('u ')) repo.conflicted += 1
      else if (line.startsWith('? ')) repo.added += 1
    }
  } else {
    for (const how of snapshot.files) {
      if (how === 'added') repo.added += 1
      else if (how === 'removed') repo.deleted += 1
      else repo.modified += 1
    }
  }
  return repo
}

/**
 * The jj working copy where jj is installed and the session's root is in a jj
 * repository; otherwise the git branch, whether the root is a linked
 * worktree, and what is pending, from one `git status`. Null outside both.
 */
const readRepo = async ($: EngineInterface): Promise<Repo | null> => {
  const cwd = await $.session.root()
  const known = await attempt(() => $.session.repo())
  // The remote's owner/name, from the engine where it knows it, else parsed from the URL; else the main working tree's folder.
  const name = known?.name ?? ownerAndName(known?.remote ?? null) ?? base(known?.root ?? cwd)
  const snapshot = await readWorkingCopy($, cwd)
  if (snapshot !== null) return readJJ($, cwd, name, snapshot)

  const status = await git($, cwd, ['status', '--porcelain=v2', '--branch', '--untracked-files=normal'])
  if (status === null) return null
  const repo = blank(name)
  for (const line of status.split('\n')) {
    if (line.startsWith('# branch.head ')) repo.branch = line.slice('# branch.head '.length)
    else if (line.startsWith('# branch.ab ')) {
      const ab = /\+(\d+) -(\d+)/.exec(line)
      repo.ahead = Number(ab?.[1] ?? 0)
      repo.behind = Number(ab?.[2] ?? 0)
    } else if (line.startsWith('1 ') || line.startsWith('2 ')) {
      const xy = line.slice(2, 4)
      if (xy[0] !== '.') repo.staged += 1
      if (xy[1] !== '.') repo.modified += 1
    } else if (line.startsWith('u ')) repo.conflicted += 1
    else if (line.startsWith('? ')) repo.untracked += 1
  }
  const dirs = await git($, cwd, ['rev-parse', '--git-dir', '--git-common-dir', '--show-toplevel'])
  if (dirs !== null) {
    const [gitDir, commonDir, top] = dirs.trim().split('\n')
    if (gitDir !== undefined && commonDir !== undefined && gitDir !== commonDir && top !== undefined) {
      repo.worktree = base(top)
    }
  }
  return repo
}

const refreshRepo = async ($: EngineInterface) => {
  const repo = await attempt(() => readRepo($))
  await update($, usage, u => ({ ...u, repo }))
}

const WRITERS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash'])

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await refreshFigures($, await $.session.usage())
    await refreshAgents($)
    await refreshRepo($)
    $.clock.every(TICK_MS, () => {
      void $.session
        .usage()
        .then(figures => refreshFigures($, figures))
        .then(() => refreshAgents($))
        .then(() => refreshRepo($))
    })

    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    await refreshFigures($, e)

    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    await refreshAgents($)
    await refreshRepo($)

    return done
  }).catch(($, e, next) => next(e))

  on('tool.call', async ($, e, next) => {
    const ran = await next(e)
    if (WRITERS.has(e.tool)) await refreshRepo($)

    return ran
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    const spawned = await next(e)
    await refreshAgents($)

    return spawned
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const u = await read($, usage)
    const { Box, Text } = $.ui.resolve(e)

    type Scoped = { name: string; percent: number }

    const meter = (
      key: string,
      glyph: string,
      percent: number,
      label: string,
      detail: string,
      scoped: Scoped[] = [],
    ) => (
      <Box key={key} gap={1}>
        <Text color={toneOf(Math.max(percent, ...scoped.map(one => one.percent)))}>{glyph}</Text>
        <Text>
          <Text weight="semibold" tabular>
            {percent}%
          </Text>{' '}
          {scoped.length > 0 && <Text dimColor>all (</Text>}
          {scoped.map((one, i) => (
            <Text>
              {i > 0 && <Text dimColor>, </Text>}
              <Text weight="semibold" tabular>
                {one.percent}%
              </Text>{' '}
              <Text dimColor>{one.name}</Text>
            </Text>
          ))}
          {scoped.length > 0 && <Text dimColor>) </Text>}
          <Text dimColor>
            {label}
            {detail === '' ? '' : ` · ${detail}`}
          </Text>
        </Text>
      </Box>
    )

    const fill =
      u.contextTokens === null || u.contextWindow === null
        ? ''
        : `${tokens(u.contextTokens)} of ${tokens(u.contextWindow)}`

    // In a jj repository: what @ changes, in jj's terms ("no changes" is how `jj status` puts it).
    const pending = (r: Repo) => {
      const parts =
        r.workingCopy === null
          ? [
              r.conflicted > 0 && `${r.conflicted} conflicted`,
              r.staged > 0 && `${r.staged} staged`,
              r.modified > 0 && `${r.modified} modified`,
              r.untracked > 0 && `${r.untracked} untracked`,
            ]
          : [
              r.conflicted > 0 ? `${r.conflicted} conflicted` : r.workingCopy.conflict && 'conflicted',
              r.modified > 0 && `${r.modified} modified`,
              r.added > 0 && `${r.added} added`,
              r.deleted > 0 && `${r.deleted} deleted`,
            ]
      const said = parts.filter((part): part is string => typeof part === 'string')
      if (said.length > 0) return said.join(', ')
      return r.workingCopy === null ? 'clean' : 'no changes'
    }

    const sync = (r: Repo) =>
      [r.ahead > 0 && `${r.ahead} ahead`, r.behind > 0 && `${r.behind} behind`]
        .filter((part): part is string => typeof part === 'string')
        .join(', ')

    // `jj log`'s way of writing @: the workspace, then the change ID with its unique prefix stressed.
    const workingCopyLabel = (name: string, wc: WorkingCopy) => (
      <Text>
        <Text dimColor>{name} </Text>
        <Text weight="semibold">
          {wc.workspace}@ {wc.changePrefix}
        </Text>
        <Text dimColor>{wc.changeRest}</Text>
        {wc.bookmarks.length > 0 && <Text dimColor> · on {wc.bookmarks.join(', ')}</Text>}
      </Text>
    )

    const branchLabel = (r: Repo) => (
      <Text>
        <Text dimColor>{r.name} </Text>
        <Text weight="semibold">{r.branch === '' ? 'detached' : r.branch}</Text>
        {r.worktree === null ? '' : ' '}
        {r.worktree !== null && <Text dimColor>· worktree {r.worktree}</Text>}
      </Text>
    )

    const repoRow = (r: Repo) => {
      const isConflicted = r.conflicted > 0 || r.workingCopy?.conflict === true
      const isDirty = r.staged + r.modified + r.added + r.deleted + r.untracked + r.conflicted > 0
      return (
        <Box columnGap={3} rowGap={0} flexWrap="wrap">
          <Box key="branch" gap={1}>
            <Text color={isConflicted ? 'error' : isDirty ? 'warning' : 'success'}>⎇</Text>
            {r.workingCopy === null ? branchLabel(r) : workingCopyLabel(r.name, r.workingCopy)}
          </Box>
          <Text dimColor>{pending(r)}</Text>
          {sync(r) !== '' && <Text dimColor>{sync(r)}</Text>}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
      <Box columnGap={3} rowGap={0} flexWrap="wrap">
        {meter('context', '◉', u.contextPercent ?? 0, 'context', fill)}
        {u.meters
          .filter(m => {
            const base = baseOf(m.kind)
            return base === undefined || !u.meters.some(o => o.kind === base)
          })
          .map(m => {
            const left = timeLeft(m.resetsAt, u.now)
            const scoped = u.meters
              .filter(o => baseOf(o.kind) === m.kind)
              .map(o => ({ name: nameOf(o.kind, m.kind), percent: o.percent }))
            return meter(
              m.kind,
              glyphOf(m.kind),
              m.percent,
              labelOf(m.kind),
              left === '' ? '' : `resets in ${left}`,
              scoped,
            )
          })}
        {u.agents > 0 && (
          <Box key="agents" gap={1}>
            <Text dimColor>⚙</Text>
            <Text>
              <Text weight="semibold">{u.agents}</Text>{' '}
              <Text dimColor>{u.agents === 1 ? 'agent running' : 'agents running'}</Text>
            </Text>
          </Box>
        )}
      </Box>
      {u.repo !== null && repoRow(u.repo)}
      </Box>
    )
  })
}
