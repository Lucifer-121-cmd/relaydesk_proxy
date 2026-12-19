import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { openConfig, privateFile } from '../src/config.mjs'
import { createService } from '../src/server.mjs'

const host = '127.0.0.1'
const apiKey = 'provider-private-value'
const json = { 'content-type': 'application/json' }

function workspace(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'relaydesk-tests-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'state', 'config.json')
}

async function setup(t, handler = (_req, res) => res.writeHead(200, json).end('{}'), options = {}) {
  const configPath = workspace(t)
  const config = openConfig(configPath)
  config.update({ retry: { maxRetries: 1, baseDelayMs: 5, maxWaitMs: 4000 }, ...options })
  const logs = [], received = []
  const upstream = http.createServer((req, res) => {
    req.resume()
    received.push([req.url, req.headers.authorization])
    handler(req, res)
  })
  const service = createService({ config, host, configPath, log: entry => logs.push(entry) })
  t.after(async () => {
    upstream.closeAllConnections()
    upstream.close()
    await service.close()
  })
  upstream.listen(0, host)
  await once(upstream, 'listening')
  service.server.listen(0, host)
  await once(service.server, 'listening')
  const baseUrl = 'http://' + host + ':' + upstream.address().port + '/v1'
  const address = service.address()
  const request = (path, init = {}) => fetch(address + path, { signal: AbortSignal.timeout(6000), ...init })
  const post = async (action, values, status = 200) => {
    const response = await request('/portal/' + action, {
      method: 'POST', headers: { ...json, 'x-relaydesk': '1', origin: address }, body: JSON.stringify(values),
    })
    assert.equal(response.status, status, action)
    return response.json()
  }
  const add = (extra = {}) => post('providers', { name: 'Primary', baseUrl, apiKey, ...extra })
  const models = token => request('/v1/models', { headers: { authorization: 'Bearer ' + token } })
  return { baseUrl, address, configPath, logs, received, request, post, add, models }
}

test('private files persist validated settings and never overwrite valid data on a failed edit', t => {
  const file = workspace(t)
  const config = openConfig(file)
  const mode = filename => fs.statSync(filename).mode & 0o777
  assert.equal(mode(file), 0o600)
  assert.equal(config.value.port, 20570)
  assert.equal(config.value.host, host)
  config.update({ maxInflight: 7, retry: { maxWaitMs: 8000 } })
  const saved = fs.readFileSync(file, 'utf8')
  assert.throws(() => config.update({ maxInflight: -1 }))
  assert.throws(() => config.update({ retry: { timeoutMs: 0 } }))
  assert.equal(fs.readFileSync(file, 'utf8'), saved)
  fs.chmodSync(file, 0o644)
  assert.deepEqual(openConfig(file).value, config.value)
  assert.equal(mode(file), 0o600)
  const log = file + '.log'
  fs.closeSync(privateFile(log, fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_WRONLY))
  assert.equal(mode(log), 0o600)
  fs.symlinkSync(file, file + '.link')
  assert.throws(() => openConfig(file + '.link'))
  fs.writeFileSync(file, '{broken')
  assert.throws(() => openConfig(file))
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken')
})

test('management enforces loopback host, same origin, and explicit JSON writes', async t => {
  const { request, address } = await setup(t)
  const req = http.get(address + '/portal/config', { headers: { host: 'unrelated.invalid' } })
  const [response] = await once(req, 'response')
  response.resume()
  assert.equal(response.statusCode, 403)
  for (const path of ['/portal', '/portal/config', '/metrics', '/activity.log', '/portal/events']) {
    assert.equal((await request(path, { headers: { origin: 'https://unrelated.invalid' } })).status, 403)
  }
  for (const headers of [json, { ...json, 'x-relaydesk': '1', origin: 'null' },
    { 'content-type': 'text/plain', 'x-relaydesk': '1' }]) {
    assert.equal((await request('/portal/state', { method: 'POST', headers, body: '{"running":false}' })).status, 403)
  }
  assert.equal((await (await request('/healthz')).json()).relay, 'online')
  const portal = await request('/portal')
  assert.match(portal.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.match(await portal.text(), /RelayDesk Proxy/)
})

test('provider lifecycle persists independent keys and routes only valid bearer tokens', async t => {
  const { baseUrl, request, add, models, configPath, post, received } = await setup(t)
  const first = await add()
  const second = await add({ name: 'Secondary', baseUrl: baseUrl + '/alt', apiKey: 'second-key' })
  assert.match(first.token, /^[0-9a-f]{48}$/)
  assert.match(second.token, /^[0-9a-f]{48}$/)
  assert.notEqual(first.token, second.token)
  assert.equal(fs.statSync(configPath).mode & 0o777, 0o600)
  const unauth = await request('/v1/models')
  assert.equal(unauth.status, 401)
  assert.equal(unauth.headers.get('www-authenticate'), 'Bearer')
  assert.equal((await models('0'.repeat(48))).status, 401)
  assert.equal((await models(apiKey)).status, 401)
  assert.equal(received.length, 0)

  const id = first.id
  const edited = await post('providers', { id, name: 'Renamed', baseUrl: baseUrl + '/', apiKey: '' })
  assert.equal(edited.token, first.token)
  assert.equal((await post('reveal', { id })).token, first.token)
  await post('providers', { id, name: 'Changed', baseUrl: baseUrl + '/different' }, 400)
  assert.equal((await models(first.token)).status, 200)
  assert.equal((await models(second.token)).status, 200)
  assert.deepEqual(received, [['/v1/models', 'Bearer ' + apiKey], ['/v1/alt/models', 'Bearer second-key']])

  const rotated = await post('rotate', { id })
  assert.notEqual(rotated.token, first.token)
  assert.equal((await models(first.token)).status, 401)
  assert.equal((await models(rotated.token)).status, 200)
  assert.equal(openConfig(configPath).value.providers[0].token, rotated.token)
  assert.equal((await post('revoke', { id })).token, null)
  assert.equal((await models(rotated.token)).status, 401)
  assert.equal(openConfig(configPath).value.providers[0].token, null)
  await post('delete', { id })
  await post('reveal', { id }, 404)
  assert.equal((await models(second.token)).status, 200)
  assert.deepEqual(openConfig(configPath).value.providers.map(p => p.id), [second.id])
})

test('connection test uses GET /models, follows no redirects and never saves a provider', async t => {
  const { address, baseUrl, post, received, configPath } = await setup(t, (req, res) => {
    if (req.url.startsWith('/v1/redirect/')) return res.writeHead(302, { location: '/v1/models' }).end()
    res.writeHead(req.method === 'GET' ? 200 : 405).end()
  })
  const draft = { name: 'Test', apiKey, baseUrl }
  assert.equal((await post('test', draft)).status, 200)
  await post('test', { ...draft, baseUrl: baseUrl + '/redirect' }, 502)
  await post('test', { ...draft, baseUrl: address + '/v1' }, 400)
  await post('providers', { ...draft, baseUrl: 'http://provider.invalid/v1' }, 400)
  assert.deepEqual(received, [['/v1/models', 'Bearer ' + apiKey], ['/v1/redirect/models', 'Bearer ' + apiKey]])
  assert.deepEqual(openConfig(configPath).value.providers, [])
})

test('stopping the gateway leaves management available and autostart persists separately', async t => {
  const { request, post, add, models, configPath, received } = await setup(t)
  const { token } = await add()
  await post('state', { running: false, autostart: false })
  assert.equal((await models(token)).status, 503)
  assert.equal(received.length, 0)
  assert.equal((await (await request('/healthz')).json()).relay, 'stopped')
  assert.equal((await post('state', { running: true })).running, true)
  assert.equal((await models(token)).status, 200)
  assert.equal(openConfig(configPath).value.autostart, false)
})

test('settings, activity log, telemetry and logger exclude secrets, prompts and queries', async t => {
  const { request, add, logs } = await setup(t)
  const { token } = await add()
  const response = await request('/v1/responses?key=private-query', {
    method: 'POST', headers: { ...json, authorization: 'Bearer ' + token },
    body: JSON.stringify({ model: 'example-' + token + '-' + apiKey, input: 'private-prompt' }),
  })
  assert.equal(response.status, 200)
  await response.text()
  const activity = await request('/activity.log?download')
  assert.match(activity.headers.get('content-disposition'), /attachment/)
  const line = await activity.text()
  const metrics = await (await request('/metrics')).json()
  assert.equal(metrics.delivered, 1)
  assert.equal(metrics.latency.under10s.direct, 1)
  assert.equal(metrics.activity[0].path, '/v1/responses')
  assert.equal(logs.length, 1)
  assert.deepEqual(JSON.parse(line), logs[0])
  const combined = JSON.stringify([metrics, logs, line, await (await request('/portal/config')).json()])
  for (const secret of [apiKey, token, 'private-query', 'private-prompt']) assert.ok(!combined.includes(secret))
})

test('SSE reports inflight and completed calls while enforcing the concurrency limit', async t => {
  const hold = Promise.withResolvers()
  const { request, add, models, received } = await setup(t, (_req, res) => hold.promise.then(() => res.end('{}')),
    { maxInflight: 1 })
  const { token } = await add()
  const response = await request('/portal/events')
  assert.match(response.headers.get('content-type'), /text\/event-stream/)
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffered = ''
  async function until(match) {
    while (true) {
      while (!buffered.includes('\n\n')) {
        const { done, value } = await reader.read()
        assert.ok(!done)
        buffered += value
      }
      const end = buffered.indexOf('\n\n')
      const event = buffered.slice(0, end)
      buffered = buffered.slice(end + 2)
      const data = JSON.parse(event.match(/^data: (.*)$/m)[1])
      if (match(data)) return data
    }
  }
  try {
    await until(data => data.inflight === 0)
    const pending = models(token)
    const active = await until(data => data.queue[0]?.status === 'INFLIGHT')
    assert.equal(active.inflight, 1)
    const busy = await models(token)
    assert.equal(busy.status, 503)
    assert.equal(busy.headers.get('retry-after'), '1')
    hold.resolve()
    assert.equal((await pending).status, 200)
    const final = await until(data => data.delivered === 1)
    assert.equal(final.inflight, 0)
    assert.equal(final.dropped, 1)
    assert.equal(received.length, 1)
  } finally {
    hold.resolve()
    await reader.cancel()
  }
})
