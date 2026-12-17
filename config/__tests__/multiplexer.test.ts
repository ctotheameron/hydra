// `[multiplexer]`: which terminal multiplexer everything runs in. Absent: tmux.
import { describe, test, expect } from 'bun:test'
import { loadHydraConfig } from '../load.js'
import { testLoadEnv } from './load-env.js'

const load = (text: string) => loadHydraConfig(text, testLoadEnv())
const errorsOf = (text: string): string[] => {
  const r = load(text)
  if (r.ok) throw new Error('expected the load to fail')
  return r.errors.map(e => `${e.path}: ${e.message}`)
}

describe('[multiplexer]', () => {
  test('absent, or an empty table: no setting, which is tmux', () => {
    for (const text of ['', '[multiplexer]\n']) {
      const r = load(text)
      expect(r.ok && r.config.multiplexer).toBeFalsy()
    }
  })
  test('tmux and rex load, and rex takes a host', () => {
    const tmux = load('[multiplexer]\nkind = "tmux"\n')
    expect(tmux.ok && tmux.config.multiplexer).toEqual({ kind: 'tmux' })
    const rex = load('[multiplexer]\nkind = "rex"\nhost = "pomme:7297"\n')
    expect(rex.ok && rex.config.multiplexer).toEqual({ kind: 'rex', host: 'pomme:7297' })
    expect(load('[multiplexer]\nkind = "rex"\n').ok).toBe(true)
  })
  test('needs no operator: it says how hydra runs, not who reaches what', () => {
    expect(load('[multiplexer]\nkind = "rex"\n').ok).toBe(true)
  })
  test('another kind is an error that names the key and the value', () => {
    expect(errorsOf('[multiplexer]\nkind = "screen"\n')).toEqual(['multiplexer.kind: must be "tmux" or "rex", not "screen"'])
  })
  test('a host without rex is an error, since it names a Rex server', () => {
    expect(errorsOf('[multiplexer]\nhost = "pomme:7297"\n')).toEqual(['multiplexer.host: only means something when kind = "rex"'])
    expect(errorsOf('[multiplexer]\nkind = "tmux"\nhost = "pomme:7297"\n')).toEqual(['multiplexer.host: only means something when kind = "rex"'])
  })
  test('a value that is not a string, and an unknown key, are errors', () => {
    expect(errorsOf('[multiplexer]\nkind = 3\n')).toEqual(['multiplexer.kind: must be a non-empty string'])
    expect(errorsOf('[multiplexer]\nkinds = "rex"\n')).toEqual(['multiplexer.kinds: unknown key "kinds"'])
  })
})

describe('[multiplexer] kind = "rex" with an engine that only runs in tmux', () => {
  const HOME = '/home/op'
  const env = testLoadEnv({ home: HOME, sessionNames: ['spark'], isDir: p => [HOME, `${HOME}/agents/ops`].includes(p) })
  const withSpecialist = (multiplexer: string, body: string) => `operator = "op"
[people.op]
addresses = ["slack:U0OP"]
[slack.apps.default]
bot_token_env = "CONNECTOR_SLACK_BOT_TOKEN"
${multiplexer}
[specialists.ops]
workdir = "~/agents/ops"
reachable_by = []
${body}
[[rules]]
place = "slack:app-dm:*"
target = "specialist:ops"
`
  const errors = (text: string) => { const r = loadHydraConfig(text, env); return r.ok ? [] : r.errors.map(e => `${e.path}: ${e.message}`) }
  const rex = '[multiplexer]\nkind = "rex"\n'

  test('a specialist on codex is refused, by engine or by model, and the message names the way out', () => {
    expect(errors(withSpecialist('', 'engine = "codex"'))).toEqual([])
    const byEngine = errors(withSpecialist(rex, 'engine = "codex"'))
    expect(byEngine).toEqual(['specialists.ops.engine: codex only runs in tmux, so a specialist cannot use it while [multiplexer] kind = "rex"; use a Claude model or set kind = "tmux"'])
    expect(errors(withSpecialist(rex, 'model = "gpt-5"'))).toEqual([expect.stringContaining('specialists.ops.model: codex only runs in tmux')])
  })
  test('a specialist on Claude loads under rex', () => {
    expect(errors(withSpecialist(rex, 'model = "opus"'))).toEqual([])
    expect(errors(withSpecialist(rex, ''))).toEqual([])
  })
  test('tmux is unaffected', () => {
    expect(errors(withSpecialist('[multiplexer]\nkind = "tmux"\n', 'engine = "codex"'))).toEqual([])
  })
})
