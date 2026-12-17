// The terminal multiplexer hydra runs its sessions in. Everything the daemon asks of one (make a surface, ask
// whether it is there, read its screen, type into it, see when it last moved) is this interface, so the
// choice of multiplexer is one setting and not a property of each call site. A surface is a named place a
// command runs, and its name is the session's tmuxName.
//
// Key names are tmux's ('Enter', 'Escape', 'C-c'): every backend takes that vocabulary.

import { execFile, execFileSync } from 'child_process'
import type { MultiplexerConfig } from '../config/types.js'
import { createRexMultiplexer } from './multiplexer-rex.js'
import { withRaisedFdLimit } from '../shared/spawn-env.js'
import { hasFreeze, tmuxCreateSession, tmuxServerState, tmuxSessionState, tmuxSync, tmuxTimedOut, TMUX_HOLD_MS, windowActivity, windowActivitySync } from './tmux.js'

/** A surface as its multiplexer reports it: `dead` only when it answered that the surface isn't there. */
export type SurfaceState = 'alive' | 'dead' | 'not responding'
export type ServerState = 'running' | 'not running' | 'not responding'

/** What is typed into a surface: literal text then a key (Enter unless named), or named keys alone. */
export type SurfaceInput =
  | { text: string; trailingKey?: string }
  | { keys: readonly string[] }

export type CreateOptions = { timeout?: number }
export type CaptureOptions = {
  /** Lines of scrollback above the visible screen. Omit for the visible screen only. */
  lines?: number
  /** Keep the colors and styles, as escape sequences. */
  ansi?: boolean
  /** Join the lines the terminal wrapped, so each line is one the program wrote. */
  join?: boolean
}

export interface Multiplexer {
  readonly kind: 'tmux' | 'rex'
  /** How long after one call timed out the multiplexer is not asked to read, and so when a retry is worth making. */
  readonly holdMs: number
  /** The multiplexer's server as `hydra health` reports it. */
  serverState(): ServerState
  /** A surface's state. `not responding` is not `dead`: callers act on `dead` for good. */
  state(name: string, opts?: { ignoreHold?: boolean }): SurfaceState
  /** Not responding reads as present, since a slow multiplexer is not a dead surface. */
  has(name: string): boolean
  /** The names of every surface. */
  list(): string[]
  /** Runs `command` (a shell command line) in a new surface and says what state it is in just after. */
  create(name: string, command: string, opts?: CreateOptions): SurfaceState
  kill(name: string): void
  /** The surface's screen as plain text, trailing blank lines removed. */
  capture(name: string, opts?: CaptureOptions): string
  send(name: string, input: SurfaceInput, opts?: { timeout?: number }): void
  /** Types without blocking the loop. Says whether it was delivered. */
  sendAsync(name: string, input: SurfaceInput): Promise<boolean>
  /** Pastes `text` as a bracketed paste, then presses Enter. Says whether it was delivered. */
  paste(name: string, text: string, opts?: { buffer?: string }): Promise<boolean>
  /** `capture` without blocking the loop, or null when the multiplexer can't say. */
  captureAsync(name: string, opts?: CaptureOptions): Promise<string | null>
  /** Epoch seconds the surface last produced output, or null when it can't say. */
  activityEpoch(name: string): number | null
  activityEpochAsync(name: string): Promise<number | null>
  /** Epoch seconds the surface was made, or null when it can't say. */
  createdEpoch(name: string): number | null
  /** The pid of the process the surface started, or null when it can't say. */
  rootPid(name: string): number | null
  /** Appends everything the surface prints to `path`. */
  recordOutput(name: string, path: string): void
  /** The command line that attaches a terminal to the surface, or null when it is opened another way (a Rex session is opened in the Rex app). */
  attachCommand(name: string): string[] | null
  /** Whether `err`, thrown by one of the calls above, is the multiplexer not answering in time. */
  timedOut(err: unknown): boolean
}

/** One tmux command off the loop: its stdout, or null when it failed or was killed at `timeout`. */
function tmuxAsync(args: string[], timeout: number): Promise<string | null> {
  return new Promise(resolve => {
    execFile('tmux', args, { encoding: 'utf8', timeout, killSignal: 'SIGKILL' }, (err, stdout) => resolve(err ? null : stdout))
  })
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export const tmuxMultiplexer: Multiplexer = {
  kind: 'tmux',
  holdMs: TMUX_HOLD_MS,
  serverState: tmuxServerState,
  state: tmuxSessionState,
  has: name => tmuxSessionState(name) !== 'dead',
  list() {
    return tmuxSync(['ls', '-F', '#{session_name}']).split('\n').filter(Boolean)
  },
  create(name, command, opts) {
    // A tmux pane inherits its fd limit from the tmux server, so the command raises it itself.
    return tmuxCreateSession(name, [withRaisedFdLimit(command)], opts)
  },
  kill(name) {
    tmuxSync(['kill-session', '-t', name])
  },
  capture(name, opts = {}) {
    const range = opts.lines === undefined ? [] : ['-S', `-${opts.lines}`]
    return tmuxSync(['capture-pane', '-t', name, '-p', ...(opts.ansi ? ['-e'] : []), ...(opts.join ? ['-J'] : []), ...range]).trimEnd()
  },
  async captureAsync(name, opts = {}) {
    const range = opts.lines === undefined ? [] : ['-S', `-${opts.lines}`]
    return (await tmuxAsync(['capture-pane', '-t', name, '-p', ...(opts.ansi ? ['-e'] : []), ...(opts.join ? ['-J'] : []), ...range], 5_000))?.trimEnd() ?? null
  },
  send(name, input, opts) {
    const send = (args: string[]) => tmuxSync(['send-keys', '-t', name, ...args], { timeout: opts?.timeout })
    if ('keys' in input) send([...input.keys])
    else { send(['-l', input.text]); send([input.trailingKey ?? 'Enter']) }
  },
  async sendAsync(name, input) {
    const send = async (args: string[]) => (await tmuxAsync(['send-keys', '-t', name, ...args], 3_000)) !== null
    if ('keys' in input) return send([...input.keys])
    return (await send(['-l', input.text])) && send([input.trailingKey ?? 'Enter'])
  },
  async paste(name, text, opts) {
    const buffer = opts?.buffer ?? 'hydra-resend'
    return (await tmuxAsync(['set-buffer', '-b', buffer, text], 3_000)) !== null
      && (await tmuxAsync(['paste-buffer', '-p', '-d', '-b', buffer, '-t', name], 3_000)) !== null
      && (await tmuxAsync(['send-keys', '-t', name, 'Enter'], 3_000)) !== null
  },
  activityEpoch: windowActivitySync,
  activityEpochAsync: windowActivity,
  createdEpoch(name) {
    try {
      const epoch = Number(tmuxSync(['display-message', '-p', '-t', `=${name}:`, '#{session_created}']).trim())
      return Number.isFinite(epoch) && epoch > 0 ? epoch : null
    } catch { return null }
  },
  rootPid(name) {
    try {
      const pid = parseInt(tmuxSync(['list-panes', '-t', name, '-F', '#{pane_pid}']).trim(), 10)
      return Number.isFinite(pid) ? pid : null
    } catch { return null }
  },
  recordOutput(name, path) {
    tmuxSync(['pipe-pane', '-o', '-t', name, `cat >> ${shq(path)}`])
  },
  attachCommand: name => ['tmux', 'attach', '-t', name],
  timedOut: tmuxTimedOut,
}

/** The multiplexer `[multiplexer]` names, tmux when it names none. Throws when the build has no backend for it. */
export function selectMultiplexer(config?: MultiplexerConfig, which: (bin: string) => string | null = Bun.which): Multiplexer {
  if ((config?.kind ?? 'tmux') === 'tmux') return tmuxMultiplexer
  if (!which('rex')) throw Error('hydra.toml sets [multiplexer] kind = "rex", but the rex command is not on PATH')
  return createRexMultiplexer({ host: config?.host })
}

/**
 * Refuses an engine the multiplexer in use cannot run. Codex and omp address tmux windows and panes directly, so
 * under another multiplexer they would start in tmux behind the setting's back, or fail half way: they stop here.
 */
export function requireTmux(engine: string): void {
  const kind = multiplexer().kind
  if (kind !== 'tmux') throw Error(`the ${engine} engine only runs in tmux, and this daemon's multiplexer is ${kind}: use a Claude model, or set [multiplexer] kind = "tmux" and restart`)
}

let current: Multiplexer = tmuxMultiplexer

/** The multiplexer the daemon runs its surfaces in. */
export function multiplexer(): Multiplexer {
  return current
}

/** Picks the multiplexer for the process. With no argument, tmux again. */
export function setMultiplexer(m: Multiplexer = tmuxMultiplexer): void {
  current = m
}

/** Whether `freeze`, the renderer surfaceScreenshot needs, is installed. */
export { hasFreeze }

/**
 * A surface as a PNG at `outPath`: its styled screen, rendered by `freeze` (which must be installed). Throws if
 * either fails. `freeze` keeps its own 10 s: it renders, it does not wait on the multiplexer.
 */
export function surfaceScreenshot(name: string, outPath: string): void {
  const ansi = multiplexer().capture(name, { ansi: true })
  execFileSync('freeze', ['-o', outPath, '--language', 'bash'], { input: ansi, stdio: 'pipe', timeout: 10_000, killSignal: 'SIGKILL' })
}

const ageS = (epoch: number) => Date.now() / 1000 - epoch

/** Active within the last `thresholdSeconds`; a failed lookup reads as not active. */
export function isRecentlyActiveSync(name: string, thresholdSeconds = 60): boolean {
  const epoch = multiplexer().activityEpoch(name)
  return epoch !== null && ageS(epoch) < thresholdSeconds
}

export async function isRecentlyActive(name: string, thresholdSeconds = 60): Promise<boolean> {
  const epoch = await multiplexer().activityEpochAsync(name)
  return epoch !== null && ageS(epoch) < thresholdSeconds
}

/** Silent for MORE than `seconds`: true only when the multiplexer answered. A failed lookup is unknown, not silence. */
export function silentLongerThanSync(name: string, seconds: number): boolean {
  const epoch = multiplexer().activityEpoch(name)
  return epoch !== null && ageS(epoch) > seconds
}

export async function silentLongerThan(name: string, seconds: number): Promise<boolean> {
  const epoch = await multiplexer().activityEpochAsync(name)
  return epoch !== null && ageS(epoch) > seconds
}
