// The Claude engine runs its surface through whichever Multiplexer is set: here a recording stand-in, so
// nothing about it is tmux's.
import { describe, test, expect, afterEach } from 'bun:test'
import { ClaudeEngine } from '../engines/claude-engine.js'
import { setMultiplexer, tmuxMultiplexer, type Multiplexer } from '../multiplexer.js'

function recording(overrides: Partial<Multiplexer> = {}) {
  const calls: unknown[][] = []
  const rec = <K extends keyof Multiplexer>(name: K, result?: unknown) =>
    ((...args: unknown[]) => { calls.push([name, ...args]); return result }) as unknown as Multiplexer[K]
  const mux: Multiplexer = {
    kind: 'rex', holdMs: 5_000,
    serverState: rec('serverState', 'running'), state: rec('state', 'alive'), has: rec('has', true), list: rec('list', []),
    create: rec('create', 'alive'), kill: rec('kill'), capture: rec('capture', 'screen'), captureAsync: rec('captureAsync', Promise.resolve('screen')),
    send: rec('send'), sendAsync: rec('sendAsync', Promise.resolve(true)), paste: rec('paste', Promise.resolve(true)),
    activityEpoch: rec('activityEpoch', 1_700_000_000), activityEpochAsync: rec('activityEpochAsync', 1_700_000_000),
    createdEpoch: rec('createdEpoch', 1_690_000_000), rootPid: rec('rootPid', 4242), recordOutput: rec('recordOutput'),
    attachCommand: name => ['rex', 'attach', name], timedOut: err => (err as { code?: string }).code === 'ETIMEDOUT',
    ...overrides,
  }
  setMultiplexer(mux)
  return calls
}

const engine = new ClaudeEngine({} as never)
const info = { tmuxName: 'sage' } as never

describe('ClaudeEngine on a Multiplexer', () => {
  afterEach(() => setMultiplexer(tmuxMultiplexer))

  test('isAlive, surface and peek read the surface by name', () => {
    const calls = recording()
    expect(engine.isAlive(info)).toBe(true)
    expect(engine.surface(info)).toBe('sage')
    expect(engine.peek(info, 20)).toBe('screen')
    expect(calls).toEqual([['has', 'sage'], ['has', 'sage'], ['capture', 'sage', { lines: 20 }]])
  })

  test('a surface that is gone has no surface name', () => {
    recording({ has: () => false })
    expect(engine.surface(info)).toBeNull()
  })

  test('sendKeys types text then the trailing key, or named keys when raw', async () => {
    const calls = recording()
    await engine.sendKeys(info, 'hello')
    await engine.sendKeys(info, 'C-c Enter', { raw: true })
    expect(calls).toEqual([
      ['send', 'sage', { text: 'hello', trailingKey: undefined }, { timeout: 3_000 }],
      ['send', 'sage', { keys: ['C-c', 'Enter'] }, { timeout: 3_000 }],
    ])
  })

  test('interrupt sends Escape without waiting', async () => {
    const calls = recording()
    await engine.interrupt(info)
    expect(calls).toEqual([['sendAsync', 'sage', { keys: ['Escape'] }]])
  })

  test('stop kills the surface, and says so when it did not answer or is still there', async () => {
    let calls = recording()
    expect(await engine.stop(info)).toEqual({ status: 'stopped' })
    expect(calls.at(-1)).toEqual(['kill', 'sage'])
    recording({ kill: () => { throw Object.assign(new Error('slow'), { code: 'ETIMEDOUT' }) } })
    expect(await engine.stop(info)).toEqual({ status: 'uncertain', reason: 'tmux not responding' })
    recording({ kill: () => { throw new Error('x') }, has: () => true })
    expect(await engine.stop(info)).toEqual({ status: 'uncertain', reason: 'tmux session sage is still running' })
    recording({ kill: () => { throw new Error('x') }, has: () => false })
    expect(await engine.stop(info)).toEqual({ status: 'stopped' })
  })
})
