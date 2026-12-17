// The terminal multiplexer hydra runs its sessions in. Everything the daemon asks of one (make a surface, ask
// whether it is there, read its screen, type into it, see when it last moved) is this interface, so the
// choice of multiplexer is one setting and not a property of each call site. A surface is a named place a
// command runs, and its name is the session's tmuxName.
//
// Key names are tmux's ('Enter', 'Escape', 'C-c'): every backend takes that vocabulary.

import { withRaisedFdLimit } from '../shared/spawn-env.js'
import { tmuxCreateSession, tmuxServerState, tmuxSessionState, tmuxSync, tmuxTimedOut, windowActivity, windowActivitySync } from './tmux.js'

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
}

export interface Multiplexer {
  readonly kind: 'tmux' | 'rex'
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
  /** Starts typing and does not wait for it: for a key that must go out even when the multiplexer is slow. */
  sendAsync(name: string, input: SurfaceInput): void
  /** Epoch seconds the surface last produced output, or null when it can't say. */
  activityEpoch(name: string): number | null
  activityEpochAsync(name: string): Promise<number | null>
  /** Epoch seconds the surface was made, or null when it can't say. */
  createdEpoch(name: string): number | null
  /** The pid of the process the surface started, or null when it can't say. */
  rootPid(name: string): number | null
  /** Appends everything the surface prints to `path`. */
  recordOutput(name: string, path: string): void
  /** The command line that attaches a terminal to the surface. */
  attachCommand(name: string): string[]
  /** Whether `err`, thrown by one of the calls above, is the multiplexer not answering in time. */
  timedOut(err: unknown): boolean
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export const tmuxMultiplexer: Multiplexer = {
  kind: 'tmux',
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
    return tmuxSync(['capture-pane', '-t', name, '-p', ...range]).trimEnd()
  },
  send(name, input, opts) {
    const send = (args: string[]) => tmuxSync(['send-keys', '-t', name, ...args], { timeout: opts?.timeout })
    if ('keys' in input) send([...input.keys])
    else { send(['-l', input.text]); send([input.trailingKey ?? 'Enter']) }
  },
  sendAsync(name, input) {
    const keys = 'keys' in input ? [...input.keys] : ['-l', input.text]
    Bun.spawn(['tmux', 'send-keys', '-t', name, ...keys], { stdio: ['pipe', 'pipe', 'pipe'] })
    if ('text' in input) Bun.spawn(['tmux', 'send-keys', '-t', name, input.trailingKey ?? 'Enter'], { stdio: ['pipe', 'pipe', 'pipe'] })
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

let current: Multiplexer = tmuxMultiplexer

/** The multiplexer the daemon runs its surfaces in. */
export function multiplexer(): Multiplexer {
  return current
}

/** Picks the multiplexer for the process. With no argument, tmux again. */
export function setMultiplexer(m: Multiplexer = tmuxMultiplexer): void {
  current = m
}
