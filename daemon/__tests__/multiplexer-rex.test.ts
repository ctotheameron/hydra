// The Rex backend of the Multiplexer interface. The first half runs it against a stand-in for `rex`, so each
// call is checked as the command it makes. The second half runs it against a real `rex` server of its own,
// on a private socket, and is skipped where `rex` is not installed.
import { describe, test, expect, afterAll, beforeAll } from 'bun:test'
import { execFileSync, spawn, type ChildProcess } from 'child_process'
import { existsSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { requireTmux, selectMultiplexer, setMultiplexer, tmuxMultiplexer } from '../multiplexer.js'
import { REX_HOLD_MS, createRexMultiplexer, rexKey } from '../multiplexer-rex.js'

describe('rexKey', () => {
  test('tmux key names become rex ones', () => {
    expect(['Enter', 'Escape', 'Tab', 'BSpace', 'Up', 'C-c', 'C-m', 'M-x', 'S-Left', 'C-S-Tab', 'q'].map(rexKey))
      .toEqual(['enter', 'escape', 'tab', 'backspace', 'up', 'ctrl+c', 'enter', 'alt+x', 'shift+left', 'ctrl+shift+tab', 'q'])
  })
})

function stub(answer: (args: string[], input?: string) => string = () => '') {
  const calls: { args: string[]; input?: string }[] = []
  const clock = { now: 1_700_000_000_000 }
  const exec = ((_f: string, args: string[], o: { input?: string }) => {
    // The global flags come first, and are not what is being checked.
    const rest = args.slice(args.indexOf('--timeout') + 2)
    calls.push({ args: rest, input: o.input })
    return answer(rest, o.input)
  }) as any
  const mux = createRexMultiplexer({ host: 'pomme:7297', seam: { exec, now: () => clock.now } })
  return { mux, calls, clock }
}
const sessions = (...labels: string[]) => JSON.stringify({ sessions: labels.map(label => ({ label, session_id: `session:${label}` })) })
const blocks = (n = 1) => JSON.stringify({ blocks: Array.from({ length: n }, (_, i) => ({ block_id: `block:${i}` })) })
/** `rex ls` lists `labels`, and `rex block ls` finds a terminal in each but those in `empty`. Anything else is `rest`'s. */
const listing = (labels: string[], empty: string[] = [], rest: (args: string[]) => string = () => '') => (args: string[]) =>
  args[0] === 'ls' ? sessions(...labels) : args[0] === 'block' && args[1] === 'ls' ? blocks(empty.includes(args[3]!) ? 0 : 1) : rest(args)

describe('createRexMultiplexer on a stand-in rex', () => {
  test('state is alive when the label is listed, dead when rex lists others, and not responding when rex fails', () => {
    const f = stub(listing(['a', 'b', 'left']))
    expect(f.mux.state('a')).toBe('alive')
    expect(f.mux.state('c')).toBe('dead')
    expect(f.mux.has('c')).toBe(false)
    expect(f.mux.list()).toEqual(['a', 'b', 'left'])
    const broken = stub(() => { throw Object.assign(new Error('connection refused'), { status: 1 }) })
    expect(broken.mux.state('a')).toBe('not responding')
    expect(broken.mux.has('a')).toBe(true)
    expect(broken.mux.serverState()).toBe('not running')
  })

  test('a session whose command exited is dead, though rex still lists it', () => {
    const f = stub(listing(['gone'], ['gone']))
    expect(f.mux.state('gone')).toBe('dead')
    expect(f.mux.has('gone')).toBe(false)
  })

  test('every call goes to the configured host, and reads do not start a server', () => {
    let argv: string[] = []
    const exec = ((_f: string, args: string[]) => { argv = args; return sessions() }) as any
    createRexMultiplexer({ host: 'pomme:7297', seam: { exec } }).list()
    expect(argv.slice(0, 3)).toEqual(['-S', 'pomme:7297', '--autostart=false'])
  })

  test('create makes one session named for the surface, running the command through sh', () => {
    const f = stub(listing(['a']))
    f.mux.create('b', 'echo hi')
    const made = f.calls.find(c => c.args[0] === 'new')!
    expect(made.args).toEqual(['new', 'b', '--', 'sh', '-c', 'echo hi'])
    expect(f.mux.createdEpoch('b')).toBe(1_700_000_000)
    expect(f.mux.createdEpoch('other')).toBeNull()
  })

  test('create refuses a name already in use, since rex would make a second session with that label', () => {
    const f = stub(listing(['a']))
    expect(() => f.mux.create('a', 'true')).toThrow('duplicate session: a')
    expect(f.calls.some(c => c.args[0] === 'new')).toBe(false)
  })

  test('create clears the empty session a command that exited left, then reuses the name', () => {
    const f = stub(listing(['a'], ['a']))
    f.mux.create('a', 'true')
    expect(f.calls.filter(c => c.args[0] === 'kill' || c.args[0] === 'new').map(c => c.args[0])).toEqual(['kill', 'new'])
  })

  test('send types literal text through stdin, then Enter or the trailing key', () => {
    const f = stub()
    f.mux.send('a', { text: 'hello -n' })
    f.mux.send('a', { text: 'hi', trailingKey: 'C-m' })
    f.mux.send('a', { keys: ['C-c', 'Escape'] })
    expect(f.calls).toEqual([
      { args: ['send', '-s', 'a'], input: 'hello -n' }, { args: ['send-key', '-s', 'a', 'enter'], input: undefined },
      { args: ['send', '-s', 'a'], input: 'hi' }, { args: ['send-key', '-s', 'a', 'enter'], input: undefined },
      { args: ['send-key', '-s', 'a', 'ctrl+c', 'escape'], input: undefined },
    ])
  })

  test('capture is the visible screen plus the scrollback asked for, without trailing blanks', () => {
    const buffer = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n') + '\n\n'
    const f = stub(args => args[0] === 'block' ? '{"columns":80,"rows":10}' : buffer)   // rex capture --trim ends the text with one newline
    expect(f.mux.capture('a').split('\n')).toEqual(Array.from({ length: 10 }, (_, i) => `line ${91 + i}`))
    expect(f.mux.capture('a', { lines: 5 }).split('\n')).toHaveLength(15)
    expect(f.calls.filter(c => c.args[0] === 'block')).toHaveLength(1)   // the row count is kept for a while
  })

  test('activity is when the screen last changed, as seen by the reads', () => {
    let screen = 'one'
    const f = stub(() => screen)
    expect(f.mux.activityEpoch('a')).toBe(1_700_000_000)
    f.clock.now += 40_000
    expect(f.mux.activityEpoch('a')).toBe(1_700_000_000)   // unchanged: the time it first changed
    screen = 'two'
    expect(f.mux.activityEpoch('a')).toBe(1_700_000_040)
  })

  test('root pid is the terminal child, and null when rex cannot say', () => {
    expect(stub(() => '{"child":{"pid":4242,"name":"sh"}}').mux.rootPid('a')).toBe(4242)
    expect(stub(() => { throw new Error('x') }).mux.rootPid('a')).toBeNull()
  })

  test('after a timeout reads are not asked for the hold, and acts still are', () => {
    const timeout = () => { throw Object.assign(new Error('spawnSync rex ETIMEDOUT'), { code: 'ETIMEDOUT' }) }
    const written: string[] = []
    const write = process.stderr.write
    process.stderr.write = ((l: string) => { written.push(l); return true }) as any
    try {
      let hung = true
      const f = stub(args => { if (hung) timeout(); return listing(['a'])(args) })
      expect(f.mux.state('a')).toBe('not responding')
      expect(f.mux.serverState()).toBe('not responding')
      expect(f.calls).toHaveLength(1)
      expect(() => f.mux.kill('a')).toThrow()   // an act is tried
      expect(f.calls).toHaveLength(2)
      hung = false
      f.clock.now += REX_HOLD_MS
      expect(f.mux.state('a')).toBe('alive')
      expect(f.mux.timedOut(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }))).toBe(true)
    } finally { process.stderr.write = write }
    expect(written.some(l => l.includes('rex ls timed out'))).toBe(true)
    expect(written.some(l => l.includes('rex is answering again'))).toBe(true)
  })

  test('there is no terminal to attach: a Rex session is opened in the Rex app', () => {
    expect(stub().mux.attachCommand('a')).toBeNull()
  })
})

describe('selectMultiplexer and requireTmux', () => {
  test('rex without the rex command on PATH is refused, saying so', () => {
    expect(() => selectMultiplexer({ kind: 'rex' }, () => null)).toThrow('the rex command is not on PATH')
  })
  test('rex with it is the rex backend on that host', () => {
    const m = selectMultiplexer({ kind: 'rex', host: 'pomme:7297' }, () => '/usr/bin/rex')
    expect(m.kind).toBe('rex')
  })
  test('codex and omp are refused under rex and allowed under tmux', () => {
    setMultiplexer(createRexMultiplexer())
    try {
      expect(() => requireTmux('codex')).toThrow('the codex engine only runs in tmux')
      expect(() => requireTmux('omp')).toThrow('this daemon\'s multiplexer is rex')
    } finally { setMultiplexer(tmuxMultiplexer) }
    expect(() => requireTmux('codex')).not.toThrow()
  })
})

const haveRex = Bun.which('rex') !== null
describe.skipIf(!haveRex)('createRexMultiplexer on a real rex server', () => {
  let dir: string
  let server: ChildProcess
  let endpoint: string
  const mux = () => createRexMultiplexer({ host: endpoint })
  const until = async (ok: () => boolean, ms = 5_000) => { const end = Date.now() + ms; while (!ok() && Date.now() < end) await Bun.sleep(50); expect(ok()).toBe(true) }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'hydra-rex-'))
    endpoint = `unix://${join(dir, 'rex.sock')}`
    server = spawn('rex', ['server', 'run', '--listen', endpoint, '--state-dir', join(dir, 'state'), '--restore=false'], { stdio: 'ignore' })
    await until(() => existsSync(join(dir, 'rex.sock')), 10_000)
    await Bun.sleep(200)
  })
  afterAll(() => {
    try { execFileSync('rex', ['-S', endpoint, '--autostart=false', 'server', 'stop'], { stdio: 'ignore', timeout: 5_000 }) } catch {}
    server?.kill('SIGKILL')
    rmSync(dir, { recursive: true, force: true })
  })

  test('a surface is made, read, typed into, found by name, and killed', async () => {
    const m = mux()
    expect(m.serverState()).toBe('running')
    expect(m.state('alpha')).toBe('dead')
    expect(m.create('alpha', 'echo ready; exec cat')).toBe('alive')
    expect(m.list()).toEqual(['alpha'])
    expect(m.has('alpha')).toBe(true)
    await until(() => m.capture('alpha').includes('ready'))
    m.send('alpha', { text: 'typed text' })
    await until(() => m.capture('alpha').split('\n').filter(l => l.includes('typed text')).length >= 2)   // echoed by the tty, then by cat
    expect(m.rootPid('alpha')).toBeGreaterThan(0)
    expect(() => m.create('alpha', 'true')).toThrow('duplicate session')
    m.kill('alpha')
    expect(m.state('alpha')).toBe('dead')
    expect(m.list()).toEqual([])
  })

  test('activity moves when the screen does', async () => {
    const m = mux()
    m.create('beta', 'exec cat')
    const before = m.activityEpoch('beta')!
    await Bun.sleep(1_100)
    expect(m.activityEpoch('beta')).toBe(before)
    m.send('beta', { text: 'more' })
    await until(() => m.activityEpoch('beta')! > before)
    expect(await m.activityEpochAsync('beta')).toBeGreaterThanOrEqual(before)
    m.kill('beta')
  })

  test('paste lands as one line with Enter, and the async calls read and type the same surface', async () => {
    const m = mux()
    m.create('delta', 'echo ready; while IFS= read -r l; do echo "heard: $l"; done')
    await until(() => m.capture('delta').includes('ready'))
    expect(await m.paste('delta', 'pasted text')).toBe(true)
    await until(() => m.capture('delta').includes('heard: pasted text'))
    expect(await m.sendAsync('delta', { text: 'async text' })).toBe(true)
    await until(() => m.capture('delta').includes('heard: async text'))
    expect(await m.captureAsync('delta', { lines: 3, join: true })).toContain('heard: async text')
    expect(await m.paste('nowhere', 'x')).toBe(false)
    expect(await m.sendAsync('nowhere', { keys: ['Enter'] })).toBe(false)
    expect(await m.captureAsync('nowhere')).toBeNull()
    m.kill('delta')
  })

  test('a command that exits takes its surface with it', async () => {
    const m = mux()
    m.create('gamma', 'exit 0')
    await until(() => m.state('gamma') === 'dead')
  })
})
