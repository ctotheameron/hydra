// Which multiplexer the CLI uses: hydra.toml's `[multiplexer]`, read on its own when the rest of the file does not load.
import { test, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { multiplexerConfig, tmuxSessionAge } from '../helpers.js'
import { multiplexer, setMultiplexer, tmuxMultiplexer } from '../../daemon/multiplexer.js'

let stateDir: string
const at = () => ({ stateDir, platform: 'discord', configDir: join(stateDir, 'claude') })
const toml = (text: string) => writeFileSync(join(stateDir, 'hydra.toml'), text)

beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), 'hydra-cli-mux-')) })
afterEach(() => { rmSync(stateDir, { recursive: true, force: true }); setMultiplexer() })

test('no hydra.toml, or no [multiplexer] table, is tmux', () => {
  expect(multiplexerConfig(at())).toBeUndefined()
  toml('')
  expect(multiplexerConfig(at())).toBeUndefined()
})

test('a [multiplexer] table is read, with its host', () => {
  toml('[multiplexer]\nkind = "rex"\nhost = "ssh://pomme"\n')
  expect(multiplexerConfig(at())).toEqual({ kind: 'rex', host: 'ssh://pomme' })
})

test('a rex setting is still read when the rest of hydra.toml does not load', () => {
  toml('[multiplexer]\nkind = "rex"\n\n[specialists.broken]\nnot_a_key = 1\n')
  expect(multiplexerConfig(at())).toEqual({ kind: 'rex' })
})

test('the CLI default is the tmux multiplexer, and an age is null when the multiplexer cannot say when a surface was made', () => {
  expect(multiplexer()).toBe(tmuxMultiplexer)
  setMultiplexer({ ...tmuxMultiplexer, createdEpoch: () => null })
  expect(tmuxSessionAge('anything')).toBeNull()
})
