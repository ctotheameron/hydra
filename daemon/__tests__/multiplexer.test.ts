// The tmux backend of the Multiplexer interface: each call is the tmux command the daemon has always run.
// Every call goes through the tmux seam, so no tmux is touched.
import { describe, test, expect, afterEach } from 'bun:test'
import { isRecentlyActive, isRecentlyActiveSync, multiplexer, setMultiplexer, silentLongerThan, selectMultiplexer, silentLongerThanSync, tmuxMultiplexer, type Multiplexer } from '../multiplexer.js'
import { _setTmuxForTesting } from '../tmux.js'

function fakeTmux(answer: (args: string[]) => string = () => '') {
  const calls: string[][] = []
  _setTmuxForTesting({ exec: ((_f: string, args: string[]) => { calls.push(args); return answer(args) }) as any })
  return calls
}

describe('tmuxMultiplexer', () => {
  afterEach(() => { _setTmuxForTesting(); setMultiplexer() })

  test('is the multiplexer until another is set, and setting nothing restores it', () => {
    expect(multiplexer()).toBe(tmuxMultiplexer)
    const other = { ...tmuxMultiplexer, kind: 'rex' } as Multiplexer
    setMultiplexer(other)
    expect(multiplexer().kind).toBe('rex')
    setMultiplexer()
    expect(multiplexer()).toBe(tmuxMultiplexer)
  })

  test('state asks has-session for exactly that name, and a surface tmux says is missing is dead', () => {
    const calls = fakeTmux()
    expect(tmuxMultiplexer.state('a')).toBe('alive')
    expect(calls).toEqual([['has-session', '-t', '=a']])
    _setTmuxForTesting({ exec: (() => { throw Object.assign(new Error("can't find session"), { status: 1 }) }) as any })
    expect(tmuxMultiplexer.state('a')).toBe('dead')
    expect(tmuxMultiplexer.has('a')).toBe(false)
  })

  test('a tmux that does not answer reads as present, and its timeout is recognised', () => {
    const timeout = Object.assign(new Error('spawnSync tmux ETIMEDOUT'), { code: 'ETIMEDOUT' })
    _setTmuxForTesting({ exec: (() => { throw timeout }) as any })
    expect(tmuxMultiplexer.state('a')).toBe('not responding')
    expect(tmuxMultiplexer.has('a')).toBe(true)
    expect(tmuxMultiplexer.timedOut(timeout)).toBe(true)
    expect(tmuxMultiplexer.timedOut(new Error('x'))).toBe(false)
  })

  test('list names every session', () => {
    const calls = fakeTmux(() => 'alpha\nbeta\n')
    expect(tmuxMultiplexer.list()).toEqual(['alpha', 'beta'])
    expect(calls).toEqual([['ls', '-F', '#{session_name}']])
  })

  test('capture reads the visible screen, or that many lines of scrollback, without trailing blanks', () => {
    const calls = fakeTmux(() => 'screen\n\n\n')
    expect(tmuxMultiplexer.capture('a')).toBe('screen')
    expect(tmuxMultiplexer.capture('a', { lines: 60 })).toBe('screen')
    expect(calls).toEqual([['capture-pane', '-t', 'a', '-p'], ['capture-pane', '-t', 'a', '-p', '-S', '-60']])
  })

  test('send types literal text and then Enter, or the trailing key it is given', () => {
    const calls = fakeTmux()
    tmuxMultiplexer.send('a', { text: 'hello' })
    tmuxMultiplexer.send('a', { text: 'hi', trailingKey: 'C-m' })
    expect(calls).toEqual([
      ['send-keys', '-t', 'a', '-l', 'hello'], ['send-keys', '-t', 'a', 'Enter'],
      ['send-keys', '-t', 'a', '-l', 'hi'], ['send-keys', '-t', 'a', 'C-m'],
    ])
  })

  test('send types named keys alone', () => {
    const calls = fakeTmux()
    tmuxMultiplexer.send('a', { keys: ['Escape'] })
    tmuxMultiplexer.send('a', { keys: ['C-c', 'Enter'] })
    expect(calls).toEqual([['send-keys', '-t', 'a', 'Escape'], ['send-keys', '-t', 'a', 'C-c', 'Enter']])
  })

  test('activity, creation time and root pid are read from tmux, and null when it cannot say', () => {
    fakeTmux(args => args.at(-1) === '#{window_activity}' ? '1700000000\n' : args.at(-1) === '#{session_created}' ? '1690000000\n' : '4242\n')
    expect(tmuxMultiplexer.activityEpoch('a')).toBe(1_700_000_000)
    expect(tmuxMultiplexer.createdEpoch('a')).toBe(1_690_000_000)
    expect(tmuxMultiplexer.rootPid('a')).toBe(4242)
    _setTmuxForTesting({ exec: (() => { throw new Error('no server') }) as any })
    expect(tmuxMultiplexer.activityEpoch('a')).toBeNull()
    expect(tmuxMultiplexer.createdEpoch('a')).toBeNull()
    expect(tmuxMultiplexer.rootPid('a')).toBeNull()
  })

  test('recordOutput appends the surface output to the path, quoted', () => {
    const calls = fakeTmux()
    tmuxMultiplexer.recordOutput('a', "/logs/it's.log")
    expect(calls).toEqual([['pipe-pane', '-o', '-t', 'a', "cat >> '/logs/it'\\''s.log'"]])
  })

  test('kill ends the session and attach is tmux attach', () => {
    const calls = fakeTmux()
    tmuxMultiplexer.kill('a')
    expect(calls).toEqual([['kill-session', '-t', 'a']])
    expect(tmuxMultiplexer.attachCommand('a')).toEqual(['tmux', 'attach', '-t', 'a'])
  })
})

describe('activity helpers', () => {
  afterEach(() => { _setTmuxForTesting(); setMultiplexer() })
  const ago = (seconds: number) => String(Math.floor(Date.now() / 1000) - seconds)

  test('recently active and silent-longer-than read the set multiplexer, sync and async', async () => {
    fakeTmux(() => ago(30) + '\n')
    expect(isRecentlyActiveSync('a', 60)).toBe(true)
    expect(isRecentlyActiveSync('a', 10)).toBe(false)
    expect(silentLongerThanSync('a', 10)).toBe(true)
    expect(silentLongerThanSync('a', 60)).toBe(false)
    setMultiplexer({ ...tmuxMultiplexer, activityEpochAsync: async () => Math.floor(Date.now() / 1000) - 30 })
    expect(await isRecentlyActive('a', 60)).toBe(true)
    expect(await silentLongerThan('a', 10)).toBe(true)
  })

  test('a failed lookup is not active and not silence', async () => {
    _setTmuxForTesting({ exec: (() => { throw new Error('no server') }) as any })
    expect(isRecentlyActiveSync('a')).toBe(false)
    expect(silentLongerThanSync('a', 1)).toBe(false)
    setMultiplexer({ ...tmuxMultiplexer, activityEpochAsync: async () => null })
    expect(await isRecentlyActive('a')).toBe(false)
    expect(await silentLongerThan('a', 1)).toBe(false)
  })

  test('holdMs is the tmux hold', () => {
    expect(tmuxMultiplexer.holdMs).toBe(30_000)
  })
})

describe('selectMultiplexer', () => {
  test('no setting, or tmux, is the tmux backend', () => {
    expect(selectMultiplexer()).toBe(tmuxMultiplexer)
    expect(selectMultiplexer({ kind: 'tmux' })).toBe(tmuxMultiplexer)
  })
})
