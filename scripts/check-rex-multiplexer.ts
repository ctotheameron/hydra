import { mkdtempSync, mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { execFileSync, spawnSync } from 'child_process'
import assert from 'assert/strict'
// Opt-in end-to-end check of the Rex multiplexer: spawns a session through the daemon's own spawn path onto a
// private Rex server, and drives a plain surface through the same interface. HOME, state and the Rex server
// are all private to the run, so no live session is touched.
//   bun scripts/check-rex-multiplexer.ts --run
if (!process.argv.includes('--run')) {
  console.error('Usage: bun scripts/check-rex-multiplexer.ts --run')
  process.exit(1)
}
const root = process.env.REX_CHECK_ROOT ?? mkdtempSync('/tmp/hrx-')
if (!process.env.REX_CHECK_ROOT) {
  const r = spawnSync(process.execPath, [process.argv[1]!, '--run'], { stdio: 'inherit', env: { ...process.env, HOME: root, REX_CHECK_ROOT: root } })
  process.exit(r.status ?? 1)
}
for (const dir of ['state', 'rex']) mkdirSync(join(root, dir))
const host = `unix://${join(root, 'rex.sock')}`
const server = Bun.spawn(['rex', 'server', 'run', '--listen', host, '--state-dir', join(root, 'rex'), '--restore=false'], { stdout: 'ignore', stderr: 'ignore' })
const rex = (...args: string[]) => execFileSync('rex', ['-S', host, '--autostart=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
for (let i = 0; i < 50; i++) { try { rex('ls', '--json'); break } catch { await Bun.sleep(100) } }

process.env.CHAT_PLATFORM = 'discord'
process.env.DISCORD_BOT_TOKEN = 'rex-check'
process.env.DEFAULT_SESSION_CHANNEL = '900000000000000001'
process.env.HYDRA_STATE_DIR = join(root, 'state')
process.env.DISCORD_STATE_DIR = join(root, 'state')
process.env.CLAUDE_CONFIG_DIR = join(root, '.claude')
process.env.SPAWN_CWD = root
const repo = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const { gateway } = await import(repo + '/daemon/config.ts')
const sent: string[] = []
Object.assign(gateway, {
  send: async (_id: string, text: string) => { sent.push(text); return { id: 'test-message' } },
  edit: async () => {}, react: async () => {}, getThreadUrl: async () => '',
  createThread: async () => ({ id: String(1_000_000_000_000_000_000n + BigInt(Date.now()) * 1000n + BigInt(sent.length)), url: '' }),
  fetchChannel: async () => ({ isThread: true, parentId: 'parent', type: 'thread' }),
  getThreadStarterInfo: async () => null, updateSessionVisual: async () => {}, renameThread: async () => {},
})
const { syncMods } = await import(repo + '/shared/mods.ts')
syncMods(repo, join(root, 'state'))
const { multiplexer, setMultiplexer, selectMultiplexer } = await import(repo + '/daemon/multiplexer.ts')
setMultiplexer(selectMultiplexer({ kind: 'rex', host }))
const { registry } = await import(repo + '/daemon/sessions.ts')
const { doSpawnSession, killSession } = await import(repo + '/daemon/session-lifecycle.ts')

let lastName = ''
async function until(what: string, test: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) { if (await test()) return; await Bun.sleep(150) }
  let screen = ''
  try { screen = multiplexer().capture(lastName) } catch (err) { screen = `(no capture: ${(err as Error).message})` }
  let seen = ''
  try { seen = `state=${multiplexer().state(lastName)} labels=${rex('ls', '--json').replace(/\s+/g, ' ')} blocks=${rex('block', 'ls', '-s', lastName, '--json').replace(/\s+/g, ' ')}` } catch (err) { seen = String(err) }
  throw Error(`timed out waiting for ${what}. ${seen}\nScreen:\n${screen}`)
}

console.log('Isolated state:', root)
try {
  assert.equal(multiplexer().kind, 'rex')
  const spawned = await doSpawnSession('rex check', undefined, undefined, { promptBuilder: () => 'hello from the check' })
  const info = registry.get(spawned.sessionId)!
  const name = info.tmuxName
  lastName = name
  assert(JSON.parse(rex('ls', '--json')).sessions.some((s: { label: string }) => s.label === name))
  assert.equal(multiplexer().state(name), 'alive')
  console.log('PASS spawn: surface exists in Rex and reads alive')

  // The session runs the real claude, which a private HOME leaves at its first-run screen: enough to see a TUI
  // render through Rex and keys reach it. (Rex builds a session's PATH from the user's own shell setup, so a stand-in
  // claude placed on PATH here would not be the one that runs.)
  await until('claude to draw its first screen', () => multiplexer().capture(name).includes('Welcome to Claude Code'))
  console.log('PASS capture: the real claude TUI renders through Rex')
  const before = multiplexer().capture(name)
  multiplexer().send(name, { keys: ['Enter'] })
  await until('the first screen to change after Enter', () => multiplexer().capture(name) !== before)
  console.log('PASS send-key: Enter reaches the TUI')
  assert.equal(multiplexer().state(name), 'alive')

  // A plain surface made through the same interface, running a line echoer.
  const echo = `${name}-echo`
  multiplexer().create(echo, `echo echo-ready; while IFS= read -r line; do [ "$line" = quit ] && exit 0; echo "heard: $line"; done`)
  await until('the echoer', () => multiplexer().capture(echo).includes('echo-ready'))
  lastName = echo
  multiplexer().send(echo, { text: 'second line' })
  await until('typed text', () => multiplexer().capture(echo).includes('heard: second line'))
  console.log('PASS send: typed text and Enter reach the terminal')

  assert(await multiplexer().paste(echo, 'pasted line'))
  await until('pasted text', () => multiplexer().capture(echo).includes('heard: pasted line'))
  console.log('PASS paste: bracketed paste and Enter reach the terminal')

  const tail = await multiplexer().captureAsync(echo, { lines: 20, join: true })
  assert(tail?.includes('pasted line'))
  console.log('PASS captureAsync reads the tail, unwrapped')

  const epoch = multiplexer().activityEpoch(echo)
  assert(typeof epoch === 'number' && epoch > 0)
  assert(multiplexer().rootPid(echo) !== null)
  console.log('PASS activity time and root pid')

  multiplexer().send(echo, { text: 'quit' })
  await until('the echoer to exit', () => multiplexer().state(echo) === 'dead')
  const sleeper = `${name}-sleep`
  multiplexer().create(sleeper, 'sleep 300')
  await Bun.sleep(500)
  assert.equal(multiplexer().state(sleeper), 'alive')
  multiplexer().send(sleeper, { keys: ['C-c'] })
  lastName = sleeper
  await until('ctrl-c to end sleep', () => multiplexer().state(sleeper) === 'dead')
  multiplexer().kill(sleeper)
  console.log('PASS a command that exits reads dead, and ctrl-c ends a foreground command (Rex leaves the empty session)')

  multiplexer().kill(echo)
  assert(!JSON.parse(rex('ls', '--json')).sessions.some((s: { label: string }) => s.label === echo))
  await killSession(info, 'rex check cleanup')
  assert(!JSON.parse(rex('ls', '--json')).sessions.some((s: { label: string }) => s.label === name))
  console.log('PASS kill: nothing left in Rex')
} catch (err) {
  console.error('FAIL', err)
  process.exitCode = 1
} finally {
  for (const info of [...registry.values()]) await killSession(info, 'rex check cleanup').catch(() => {})
  try { rex('server', 'stop') } catch {}
  server.kill()
  console.log('Done; state retained:', root)
  setTimeout(() => process.exit(process.exitCode ?? 0), 1500)
}
