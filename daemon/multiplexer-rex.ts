// The Rex backend of the Multiplexer interface. Every call is one `rex` command, bounded and killed at its
// timeout like tmuxSync, and after a timeout reads are held off for a while, since a hung Rex server would
// otherwise hold the daemon's one event loop. `rex` answers in about 15 ms, so calling it per operation costs
// what a tmux call does.
//
// A surface is a Rex session whose label is the surface's name, holding one terminal. Rex allows two
// sessions with one label and then refuses to pick between them, so create() refuses a name already in use.
//
// What Rex does not have, and what stands in for it:
//   activity time     no per-terminal timestamp: the time the screen last changed, as seen by the polls
//   creation time     only for surfaces this process created
//   output recording  not provided: recordOutput does nothing
//   unreachable server  never reads as dead, only as not responding: a surface is dead only when Rex answered
//                       that its session is not listed, or has no terminal left
//   a command that exits  tmux ends the session, Rex leaves it empty: an empty session is dead, and create()
//                       clears one before it reuses the name

import { execFile, execFileSync } from 'child_process'
import type { CaptureOptions, CreateOptions, Multiplexer, ServerState, SurfaceInput, SurfaceState } from './multiplexer.js'

/** How long a sync rex call on the daemon's loop may take before it is killed. */
export const REX_TIMEOUT_MS = 2_000
/** After a sync rex call times out, rex is not asked to read anything for this long: the hold. */
export const REX_HOLD_MS = 10_000

// Calls that act. They still try during the hold, since not acting would be its own answer.
const REX_ACTS = new Set(['kill', 'send', 'send-key', 'new'])

/** tmux's key names, as `rex send-key` spells them. A name not listed is passed on lowercased. */
const KEY_NAMES: Record<string, string> = {
  Enter: 'enter', Escape: 'escape', Tab: 'tab', Space: 'space', BSpace: 'backspace', DC: 'delete',
  Up: 'up', Down: 'down', Left: 'left', Right: 'right', Home: 'home', End: 'end', PgUp: 'pageup', PgDn: 'pagedown',
  PageUp: 'pageup', PageDown: 'pagedown', 'S-Tab': 'shift+tab',
}

/** One key as `rex send-key` takes it: `C-c` is ctrl+c, `M-x` alt+x, `S-Left` shift+left. */
export function rexKey(key: string): string {
  const named = KEY_NAMES[key]
  if (named) return named
  const mods: string[] = []
  let rest = key
  for (;;) {
    const m = /^([CMS])-(.+)$/.exec(rest)
    if (!m) break
    mods.push(m[1] === 'C' ? 'ctrl' : m[1] === 'M' ? 'alt' : 'shift')
    rest = m[2]!
  }
  if (rest === 'm' && mods.length === 1 && mods[0] === 'ctrl') return 'enter'   // C-m is Enter
  return [...mods, KEY_NAMES[rest] ?? (rest.length === 1 ? rest : rest.toLowerCase())].join('+')
}

type Exec = typeof execFileSync
export type RexSeam = { exec?: Exec; now?: () => number }

export function createRexMultiplexer(opts: { host?: string; bin?: string; seam?: RexSeam } = {}): Multiplexer {
  const bin = opts.bin ?? 'rex'
  const exec: Exec = opts.seam?.exec ?? execFileSync
  const now = opts.seam?.now ?? Date.now
  let heldUntil = 0
  const created = new Map<string, number>()
  const screens = new Map<string, { hash: string; changedAt: number }>()
  const rowCache = new Map<string, { rows: number; at: number }>()

  const argv = (args: string[], o: { timeout?: number; autostart?: boolean }) =>
    [...(opts.host ? ['-S', opts.host] : []), `--autostart=${o.autostart ? 'true' : 'false'}`, '--timeout', `${o.timeout ?? REX_TIMEOUT_MS}ms`, ...args]
  const timedOut = (err: unknown): boolean => (err as { code?: string }).code === 'ETIMEDOUT'
  const exitedWithStatus = (err: unknown): boolean => typeof (err as { status?: unknown }).status === 'number'

  function rex(args: string[], o: { timeout?: number; input?: string; autostart?: boolean; ignoreHold?: boolean } = {}): string {
    const timeout = o.timeout ?? REX_TIMEOUT_MS
    if (!REX_ACTS.has(args[0]!) && !o.ignoreHold && now() < heldUntil) {
      throw Object.assign(new Error(`rex ${args[0]}: not asked, rex timed out within the last ${REX_HOLD_MS / 1000}s`), { code: 'ETIMEDOUT' })
    }
    try {
      const out = String(exec(bin, argv(args, o), { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input: o.input, timeout: timeout + 500, killSignal: 'SIGKILL' }))
      if (heldUntil) { heldUntil = 0; process.stderr.write('daemon: rex is answering again\n') }
      return out
    } catch (err) {
      if (exitedWithStatus(err) && heldUntil) { heldUntil = 0; process.stderr.write('daemon: rex is answering again\n') }
      if (!timedOut(err) || timeout > REX_TIMEOUT_MS) throw err
      if (now() >= heldUntil) process.stderr.write(`daemon: rex ${args[0]} timed out at ${timeout}ms; rex reads not asked for ${REX_HOLD_MS / 1000}s (sessions read as alive)\n`)
      heldUntil = now() + REX_HOLD_MS
      throw err
    }
  }

  const labels = (o?: { ignoreHold?: boolean }): string[] =>
    ((JSON.parse(rex(['ls', '--json'], o)) as { sessions?: { label: string }[] }).sessions ?? []).map(s => s.label)

  const hasTerminal = (name: string, o?: { ignoreHold?: boolean }): boolean =>
    ((JSON.parse(rex(['block', 'ls', '-s', name, '--json'], o)) as { blocks?: unknown[] }).blocks?.length ?? 0) > 0

  function state(name: string, o?: { ignoreHold?: boolean }): SurfaceState {
    try {
      if (!labels(o).includes(name)) return 'dead'
      return hasTerminal(name, o) ? 'alive' : 'dead'
    } catch { return 'not responding' }
  }

  function terminalRows(name: string): number {
    const hit = rowCache.get(name)
    if (hit && now() - hit.at < 30_000) return hit.rows
    const rows = Number((JSON.parse(rex(['block', 'call', '-s', name, 'size', '{}'])) as { rows?: number }).rows)
    const value = Number.isFinite(rows) && rows > 0 ? rows : 50
    rowCache.set(name, { rows: value, at: now() })
    return value
  }

  const captureArgs = (name: string, o: CaptureOptions) =>
    ['capture', '-s', name, '--trim', ...(o.ansi ? ['--format', 'vt'] : []), ...(o.join ? ['--unwrap'] : [])]
  const rawCapture = (name: string, o: CaptureOptions) => rex(captureArgs(name, o), { timeout: 5_000 })

  function capture(name: string, o: CaptureOptions = {}): string {
    const text = rawCapture(name, o).trimEnd()
    const take = terminalRows(name) + (o.lines ?? 0)
    return text.split('\n').slice(-take).join('\n')
  }

  /** One rex command off the loop: its stdout, or null when it failed or was killed at `timeout`. */
  function rexAsync(args: string[], o: { timeout: number; input?: string; autostart?: boolean }): Promise<string | null> {
    return new Promise(resolve => {
      const child = execFile(bin, argv(args, o), { encoding: 'utf8', timeout: o.timeout + 500, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 * 1024 },
        (err, stdout) => resolve(err ? null : stdout))
      child.stdin?.on('error', () => {})
      child.stdin?.end(o.input)
    })
  }

  async function sendKeysAsync(name: string, keys: string[]): Promise<boolean> {
    return (await rexAsync(['send-key', '-s', name, ...keys], { timeout: 3_000 })) !== null
  }

  function noteScreen(name: string, text: string): number {
    const hash = String(Bun.hash(text))
    const at = Math.floor(now() / 1000)
    const seen = screens.get(name)
    if (!seen || seen.hash !== hash) { screens.set(name, { hash, changedAt: at }); return at }
    return seen.changedAt
  }

  function keysOf(input: SurfaceInput): { text?: string; keys: string[] } {
    return 'keys' in input ? { keys: input.keys.map(rexKey) } : { text: input.text, keys: [rexKey(input.trailingKey ?? 'Enter')] }
  }

  return {
    kind: 'rex',
    holdMs: REX_HOLD_MS,
    serverState(): ServerState {
      try { labels(); return 'running' } catch (err) { return timedOut(err) ? 'not responding' : 'not running' }
    },
    state,
    has: name => state(name) !== 'dead',
    list: () => labels(),
    create(name: string, command: string, o?: CreateOptions): SurfaceState {
      const existing = state(name, { ignoreHold: true })
      if (existing === 'alive') throw Error(`duplicate session: ${name}`)
      if (existing === 'dead' && labels({ ignoreHold: true }).includes(name)) rex(['kill', name])   // what is left of a command that exited
      const startedAt = Math.floor(now() / 1000)
      try {
        rex(['new', name, '--', 'sh', '-c', command], { timeout: o?.timeout ?? 5_000, autostart: true })
      } catch (err) {
        if (!timedOut(err)) throw err
        if (state(name, { ignoreHold: true }) === 'alive') { created.set(name, startedAt); return 'alive' }
        throw err
      }
      created.set(name, startedAt)
      return state(name, { ignoreHold: true })
    },
    kill(name) {
      rex(['kill', name])
      created.delete(name); screens.delete(name); rowCache.delete(name)
    },
    capture,
    send(name, input, o) {
      const { text, keys } = keysOf(input)
      const timeout = o?.timeout
      if (text !== undefined) rex(['send', '-s', name], { input: text, timeout })
      rex(['send-key', '-s', name, ...keys], { timeout })
    },
    async sendAsync(name, input) {
      const { text, keys } = keysOf(input)
      if (text !== undefined && (await rexAsync(['send', '-s', name], { timeout: 3_000, input: text })) === null) return false
      return sendKeysAsync(name, keys)
    },
    async captureAsync(name, o = {}) {
      const text = await rexAsync(captureArgs(name, o), { timeout: 5_000 })
      if (text === null) return null
      const rows = o.lines === undefined ? 0 : o.lines
      return rows ? text.trimEnd().split('\n').slice(-rows).join('\n') : text.trimEnd()
    },
    async paste(name, text) {
      const blocks = await rexAsync(['block', 'ls', '-s', name, '--json'], { timeout: 3_000 })
      if (blocks === null) return false
      let blockId: string | undefined
      try { blockId = (JSON.parse(blocks) as { blocks?: { block_id?: string }[] }).blocks?.[0]?.block_id } catch { return false }
      if (!blockId) return false
      const event = JSON.stringify({ block_id: blockId, event: { type: 'paste', payload: { text } } })
      if ((await rexAsync(['api', 'call', '-s', name, 'block.event', event], { timeout: 3_000 })) === null) return false
      return sendKeysAsync(name, ['enter'])
    },
    activityEpoch(name) {
      try { return noteScreen(name, rawCapture(name, {})) } catch { return null }
    },
    activityEpochAsync(name) {
      return new Promise(resolve => {
        execFile(bin, argv(['capture', '-s', name, '--trim'], { timeout: 5_000 }), { encoding: 'utf8', timeout: 5_500, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 * 1024 },
          (err, stdout) => resolve(err ? null : noteScreen(name, stdout)))
      })
    },
    createdEpoch: name => created.get(name) ?? null,
    rootPid(name) {
      try {
        const pid = Number((JSON.parse(rex(['block', 'call', '-s', name, 'process', '{}'])) as { child?: { pid?: number } }).child?.pid)
        return Number.isFinite(pid) && pid > 0 ? pid : null
      } catch { return null }
    },
    recordOutput() {},
    attachCommand: () => null,
    timedOut,
  }
}
