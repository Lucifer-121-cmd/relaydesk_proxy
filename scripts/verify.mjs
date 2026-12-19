import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const host = '127.0.0.1'
const withCodex = process.argv.includes('--codex')
const payload = '{ "model": "relay-check", "reasoning":{"effort":"high"}, "input":"Hello ☁", "stream":true }\n'
const stubAnswer = 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hello"}\n\n' +
  'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n'
const message = {
  type: 'message', role: 'assistant', id: 'msg_local', status: 'completed',
  content: [{ type: 'output_text', text: 'RelayDesk verified.' }],
}
const frames = [
  { type: 'response.created', response: { id: 'resp_local', status: 'in_progress' } },
  { type: 'response.output_item.added', output_index: 0, item: { ...message, status: 'in_progress', content: [] } },
  { type: 'response.output_text.delta', item_id: 'msg_local', output_index: 0, content_index: 0, delta: 'RelayDesk verified.' },
  { type: 'response.output_item.done', output_index: 0, item: message },
  { type: 'response.completed', response: { id: 'resp_local', status: 'completed', output: [message],
    usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } } },
]
const answer = withCodex ? frames.map(frame =>
  'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n').join('') : stubAnswer
const attempts = []
const upstream = createServer(async (req, res) => {
  const parts = []
  for await (const chunk of req) parts.push(chunk)
  if (withCodex && req.url === '/v1/models') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[]}')
  attempts.push({ url: req.url, authorization: req.headers.authorization, body: Buffer.concat(parts) })
  if (attempts.length === 1) return res.writeHead(429, { 'retry-after': '0' }).end('{"error":{"code":"rate_limit_exceeded"}}')
  if (attempts.length === 2) return res.writeHead(503).end('{"error":{"code":"gateway_queue_full"}}')
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  if (attempts.length === 3) {
    res.write('event: response.created\ndata: {"type":"response.created","id":"discard-me"}\n\ndata: {"partial')
    await sleep(30)
    return res.destroy()
  }
  res.end(answer)
})

async function listen(server) {
  server.listen(0, host)
  await once(server, 'listening')
  return server.address().port
}

const directory = await mkdtemp(join(tmpdir(), 'relaydesk-verify-'))
let child
try {
  const baseUrl = 'http://' + host + ':' + await listen(upstream) + '/v1'
  const config = join(directory, 'config.json')
  const log = join(directory, 'activity.jsonl')
  await writeFile(config, JSON.stringify({
    retry: { maxRetries: 3, maxWaitMs: 5000, baseDelayMs: 10, maxDelayMs: 20, heartbeatMs: withCodex ? 10 : 0 },
  }), { mode: 0o600 })

  const reservation = createServer()
  const port = await listen(reservation)
  await new Promise(resolve => reservation.close(resolve))
  const address = 'http://' + host + ':' + port
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
  child = spawn(process.execPath, [cli, '--headless', '--config', config, '--port', String(port), '--host', host],
    { env: { HOME: directory, RELAYDESK_LOG_FILE: log }, stdio: ['ignore', 'ignore', 'inherit'] })
  await once(child, 'spawn')
  const signal = AbortSignal.timeout(15000)
  async function request(path, options) {
    const response = await fetch(address + path, { ...options, signal, redirect: 'error' })
    assert.ok(response.ok, path + ' returned HTTP ' + response.status)
    return response
  }
  while (true) {
    signal.throwIfAborted()
    assert.equal(child.exitCode, null, 'RelayDesk Proxy exited during startup')
    try {
      const health = await (await request('/healthz')).json()
      assert.equal(health.status, 'ok')
      break
    } catch (err) {
      if (err.cause?.code !== 'ECONNREFUSED') throw err
      await sleep(40)
    }
  }
  const initial = await (await request('/metrics')).json()
  assert.equal(initial.pid, child.pid, 'Unexpected service on test port')
  const { token } = await (await request('/portal/providers', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-relaydesk': '1' },
    body: JSON.stringify({ name: 'Simulated upstream', baseUrl, apiKey: 'local-test-key' }),
  })).json()
  assert.match(token, /^[0-9a-f]{48}$/)

  if (withCodex) {
    const home = await mkdtemp(join(directory, 'codex-'))
    const template = await readFile(new URL('../deploy/codex.toml', import.meta.url), 'utf8')
    const toml = template.replace('http://127.0.0.1:20570', address)
    await writeFile(join(home, 'config.toml'), toml + '\n[analytics]\nenabled = false\n', { mode: 0o600 })
    // Never read or modify the user's client config or inherit their provider credentials.
    const client = promisify(execFile)('codex', [
      '--strict-config', 'exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only',
      '-m', 'gpt-5.4', 'Say hello. Do not call tools.',
    ], {
      cwd: directory, env: { PATH: process.env.PATH, HOME: directory, CODEX_HOME: home, RELAYDESK_API_KEY: token },
      timeout: 20000,
    })
    client.child.stdin.end()
    const { stdout } = await client
    assert.match(stdout, /RelayDesk verified/)
    console.log('The installed Codex CLI received the simulated answer.')
  } else {
    const response = await request('/v1/responses', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: payload,
    })
    assert.equal(await response.text(), answer)
  }
  assert.equal(attempts.length, 4)
  for (const attempt of attempts) {
    assert.equal(attempt.url, '/v1/responses')
    assert.equal(attempt.authorization, 'Bearer local-test-key')
    assert.deepEqual(attempt.body, withCodex ? attempts[0].body : Buffer.from(payload))
  }

  const { delivered, retries, inflight, dropped, causes } = await (await request('/metrics')).json()
  assert.deepEqual({ delivered, retries, inflight, dropped }, { delivered: 1, retries: 3, inflight: 0, dropped: 0 })
  assert.equal(causes.rate_limit_exceeded, 1)
  assert.equal(causes.gateway_queue_full, 1)
  assert.equal(causes.stream, 1)
  child.kill('SIGTERM')
  await once(child, 'exit')
  const activity = await readFile(log, 'utf8')
  assert.equal((await stat(log)).mode & 0o777, 0o600)
  assert.equal(JSON.parse(activity).tries, 4)
  assert.ok(!activity.includes(token) && !activity.includes('local-test-key'))
  console.log('RelayDesk Proxy verified 429 → 503 → early stream drop → 200 OK')
  console.log('4 identical requests, 3 retries, 1 delivered, 0 dropped, 0 inflight')
} finally {
  upstream.closeAllConnections()
  upstream.close()
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit')
    child.kill('SIGTERM')
    const force = setTimeout(() => child.kill('SIGKILL'), 6000).unref()
    await exited
    clearTimeout(force)
  }
  await rm(directory, { recursive: true, force: true })
}
