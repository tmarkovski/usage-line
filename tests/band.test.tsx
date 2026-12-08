import { expect, mock, test } from 'claude-code/testing'
import type { AgentInfo, SessionMeasureInput } from 'claude-code'

const BAND = {
  plugin: 'usage-line',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 160,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

// Midday local time, so a minute's tick never crosses a day boundary.
const NOW = new Date(2026, 9, 25, 12, 0, 0).getTime()
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const FIGURES: Omit<SessionMeasureInput, 'changed'> = {
  context: { tokens: 76_000, window: 200_000, percent: 38 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: 3, resetsAt: new Date(NOW + 4 * HOUR + 22 * MINUTE + 30_000).toISOString() },
    { kind: 'seven_day', percentUsed: 25.4, resetsAt: new Date(NOW + 4 * DAY + 17 * HOUR + 10 * MINUTE).toISOString() },
    { kind: 'seven_day_fable', percentUsed: 0 },
  ],
}

// The band reads only `status`; the rest fills what AgentInfo requires.
const agent = (id: string, status: AgentInfo['status']): AgentInfo => ({
  id,
  description: 'Read the README',
  type: 'Explore',
  status,
  kind: 'local_agent',
  taskStatus: 'running',
  label: 'Read the README',
  startTime: NOW,
  cwd: '/repo',
  tokenCount: 0,
  tokenSamples: [],
  hasRow: true,
})

const STATUS = [
  '# branch.oid abc',
  '# branch.head feature/band',
  '# branch.upstream origin/feature/band',
  '# branch.ab +2 -1',
  '1 M. N... 100644 100644 100644 abc def hooks/register.tsx',
  '1 .M N... 100644 100644 100644 abc def README.md',
  '1 MM N... 100644 100644 100644 abc def types/index.d.ts',
  '? notes.md',
  '',
].join('\n')

const ran = (exitCode: number, stdout: string) => ({
  value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
})

// jj answers as it does outside a jj repository, so the row falls back to git.
const gitAnswers = (status: string, dirs: string) => (_: unknown, e: { argv: readonly string[] }) => {
  if (e.argv[0] === 'jj') return ran(1, '')
  return ran(0, e.argv[1] === 'status' ? status : dirs)
}

// jj's global flags come first, so its subcommand is the sixth argument.
const jjAnswers =
  (answers: { log: string; workspaceRoot: string; gitTop: string; gitStatus: string }) =>
  (_: unknown, e: { argv: readonly string[] }) => {
    if (e.argv[0] === 'jj') return ran(0, e.argv[5] === 'log' ? answers.log : answers.workspaceRoot)
    return ran(0, e.argv[1] === 'status' ? answers.gitStatus : answers.gitTop)
  }

test('the band shows the context fill, each limit with its countdown, and the running agents', async ($, on) => {
  const clock = mock.clock(on, { now: NOW })
  on('session.root', () => ({ value: '/repo/.worktrees/band' }))
  on('session.repo', () => ({ value: { root: '/repo', remote: 'git@github.com:example/project.git', internal: false, name: null } }))
  on('process.run', gitAnswers(STATUS, '/repo/.git/worktrees/band\n/repo/.git\n/repo/.worktrees/band\n'))
  on('session.usage', () => ({ value: { startedAt: NOW - 2 * HOUR - 14 * MINUTE, ...FIGURES } }))
  on('agent.list', () => ({ value: [agent('a', 'running'), agent('b', 'pending'), agent('c', 'completed')] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.measure', (_, e) => ({ changed: e.changed }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.session.measure({ ...FIGURES, changed: ['context', 'rateLimits'] })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })

    expect((await ui.find({ type: 'Text', text: /^38% context/ }))?.text).toBe('38% context · 76k of 200k')
    expect((await ui.find({ type: 'Text', text: /^3% 5-hour/ }))?.text).toBe('3% 5-hour limit · resets in 4h22m')
    expect((await ui.find({ type: 'Text', text: /^25% all/ }))?.text).toBe('25% all (0% Fable) 7-day limit · resets in 4d17h')
    expect(await ui.find({ type: 'Text', text: /^0% Fable 7-day/ })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /running$/ }))?.text).toBe('2 agents running')
    expect(await ui.find({ type: 'Text', text: /\$/ })).toBeUndefined()
    expect((await ui.find({ type: 'Text', text: /feature/ }))?.text).toBe('example/project feature/band · worktree band')
    expect((await ui.find({ type: 'Text', text: /staged/ }))?.text).toBe('2 staged, 2 modified, 1 untracked')
    expect((await ui.find({ type: 'Text', text: /ahead/ }))?.text).toBe('2 ahead, 1 behind')

    await ui.unmount()
  }

  // A minute later the countdown has moved and the figures are kept.
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await clock.advance(MINUTE)
  expect((await ui.find({ type: 'Text', text: /^3% 5-hour/ }))?.text).toBe('3% 5-hour limit · resets in 4h21m')
  await ui.unmount()
})

test('idle agents are not counted, and the band yields to a survey', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('session.root', () => ({ value: '/repo' }))
  on('session.repo', () => ({ value: { root: '/repo', remote: 'https://gitlab.example.com/group/sub/repo.git', internal: false, name: null } }))
  on('process.run', gitAnswers('# branch.head main\n', '.git\n.git\n/repo\n'))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [agent('a', 'idle'), agent('b', 'failed')] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /running$/ })).toBeUndefined()
  expect((await ui.find({ type: 'Text', text: /main/ }))?.text).toBe('sub/repo main')
  expect((await ui.find({ type: 'Text', text: /^clean$/ }))?.text).toBe('clean')
  expect(await ui.find({ type: 'Text', text: /worktree/ })).toBeUndefined()
  await ui.unmount()

  const held = await $.ui.mount({ ...BAND, props: { ...BAND.props, hasSurvey: true }, surface: 'desktop' })
  expect((await held.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  await held.unmount()
})

test('in a colocated jj repository the row shows the workspace, the change and its bookmark, with git counting the changes', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('session.root', () => ({ value: '/repo' }))
  on('session.repo', () => ({ value: { root: '/repo', remote: 'git@github.com:tmarkovski/roga.git', internal: false, name: null } }))
  on(
    'process.run',
    jjAnswers({
      log: '@\tdefault\tsl\tnnwynp\t\tmodified\nb\tmain,tm/band\n',
      workspaceRoot: '/repo\n',
      gitTop: '/repo\n',
      gitStatus: [
        '1 .M N... 100644 100644 100644 abc def hooks/register.tsx',
        '1 .M N... 100644 100644 100644 abc def README.md',
        '1 .D N... 100644 100644 000000 abc def old.md',
        '? notes.md',
        '',
      ].join('\n'),
    }),
  )
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /default@/ }))?.text).toBe('tmarkovski/roga default@ slnnwynp · on main, tm/band')
  // git's live status, not the one file jj's last snapshot saw.
  expect((await ui.find({ type: 'Text', text: /modified/ }))?.text).toBe('2 modified, 1 added, 1 deleted')
  expect(await ui.find({ type: 'Text', text: /detached|worktree|untracked/ })).toBeUndefined()
  await ui.unmount()
})

test('in a jj workspace with no git checkout of its own the counts are jj snapshot\'s, and a conflict shows', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('session.root', () => ({ value: '/repo/.claude/worktrees/band' }))
  on('session.repo', () => ({ value: { root: '/repo', remote: 'git@github.com:tmarkovski/roga.git', internal: false, name: null } }))
  on(
    'process.run',
    jjAnswers({
      log: '@\tband\tu\tuplkovz\tconflict\tmodified,added,removed,renamed\n',
      workspaceRoot: '/repo/.claude/worktrees/band\n',
      // git finds the enclosing repository, whose status isn't this workspace's.
      gitTop: '/repo\n',
      gitStatus: '? unrelated.md\n',
    }),
  )
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /band@/ }))?.text).toBe('tmarkovski/roga band@ uuplkovz')
  expect((await ui.find({ type: 'Text', text: /conflicted/ }))?.text).toBe('conflicted, 2 modified, 1 added, 1 deleted')
  await ui.unmount()
})

test('a jj working copy with no changes says so', async ($, on) => {
  mock.clock(on, { now: NOW })
  on('session.root', () => ({ value: '/repo' }))
  on('session.repo', () => ({ value: { root: '/repo', remote: null, internal: false, name: null } }))
  on('process.run', jjAnswers({ log: '@\tdefault\tq\tpvuntsm\t\t\n', workspaceRoot: '/repo\n', gitTop: '/repo\n', gitStatus: '' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: [] } }))
  on('agent.list', () => ({ value: [] }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text', text: /default@/ }))?.text).toBe('repo default@ qpvuntsm')
  expect((await ui.find({ type: 'Text', text: /^no changes$/ }))?.text).toBe('no changes')
  await ui.unmount()
})
