import http from 'node:http'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { NAME, authenticate, check, InputError, loopback, newToken, summary, upstream } from './config.mjs'
import { relay } from './relay.mjs'
import { feed, telemetry } from './telemetry.mjs'

const types = { html: 'text/html; charset=utf-8', css: 'text/css', js: 'text/javascript',
  svg: 'image/svg+xml', woff2: 'font/woff2' }
const assets = new Map()
for (const file of ['index.html', 'style.css', 'app.js', 'charts.js', 'icons.svg', 'mark.svg',
  'tower.svg', 'fonts/dm-sans.woff2', 'fonts/newsreader.woff2', 'fonts/geist-mono.woff2']) {
  const route = file === 'index.html' ? '/portal' : '/portal/' + file
  const data = fs.readFileSync(new URL('../web/' + file, import.meta.url))
  assets.set(route, { type: types[file.split('.').pop()], data })
}

function send(res, data, status = 200, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': type })
  res.end(type.startsWith('application/json') ? JSON.stringify(data) : data)
}

function management(req) {
  const host = req.headers.host
  const origin = req.headers.origin
  return loopback(req.socket.remoteAddress) &&
    /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host) &&
    (!origin || origin === 'http://' + host) &&
    (!req.headers['sec-fetch-site'] || ['same-origin', 'none'].includes(req.headers['sec-fetch-site']))
}

async function body(req) {
  check(req.headers['x-relaydesk'] === '1' && /^application\/json\b/i.test(req.headers['content-type']),
    'Expected a local portal request.', 403)
  const chunks = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    check(size <= 32768, 'Portal request too large.', 413)
    chunks.push(chunk)
  }
  let data
  try { data = JSON.parse(Buffer.concat(chunks)) } catch { throw new InputError('Invalid JSON.') }
  check(data && typeof data === 'object' && !Array.isArray(data), 'Expected an object.')
  return data
}

async function probe(provider, signal) {
  let result
  try {
    result = await fetch(provider.baseUrl + '/models', {
      headers: { authorization: 'Bearer ' + provider.apiKey }, redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    })
    await result.body?.cancel()
  } catch {
    throw new InputError('Provider unreachable. Check the base URL, TLS certificate and network.', 502)
  }
  check(result.ok, `GET /models returned HTTP ${result.status}. Check the URL, key and endpoint support.`, 502)
  return { status: result.status }
}

export function createService({ config, host, configPath, log = () => {} }) {
  let running = config.value.autostart
  const boot = Date.now()
  const shutdown = new AbortController()
  const events = feed(snapshot)
  const meter = telemetry({ changed: events.changed, log })
  const address = () => {
    const { port } = server.address()
    const hostname = ['0.0.0.0', '::'].includes(host) ? '127.0.0.1' : host
    return 'http://' + (hostname.includes(':') ? '[' + hostname + ']' : hostname) + ':' + port
  }
  function snapshot() {
    const { providers, autostart, maxInflight } = config.value
    return {
      name: NAME, pid: process.pid, startedAt: boot, now: Date.now(), running, autostart,
      endpoint: address() + '/v1', maxInflight, providerCount: providers.length, ...meter.snapshot(),
    }
  }

  function settings() {
    const { providers, retry, autostart, maxInflight } = config.value
    return { name: NAME, host, port: server.address().port, configPath, retry, autostart, maxInflight,
      providers: providers.map(summary) }
  }

  async function edit(route, input) {
    const { providers } = config.value
    if (route === '/portal/state') {
      check(input.running === undefined || typeof input.running === 'boolean', 'Invalid relay state.')
      if (input.autostart !== undefined) config.update({ autostart: input.autostart })
      if (input.running !== undefined) running = input.running
      events.changed()
      return snapshot()
    }

    const previous = providers.find(p => p.id === input.id)
    if (input.id !== undefined) check(previous, 'Provider no longer exists.', 404)
    let current
    if (route === '/portal/providers' || route === '/portal/test') {
      const values = upstream(input, previous)
      const target = new URL(values.baseUrl)
      check(!(loopback(target.hostname) && Number(target.port || (target.protocol === 'https:' ? 443 : 80))
        === server.address().port), 'The provider cannot point back to this relay.')
      if (route === '/portal/test') return probe(values, shutdown.signal)
      current = { ...values, id: previous?.id ?? randomUUID(), token: previous ? previous.token : newToken() }
    } else {
      check(previous, 'Select a provider.')
      if (route === '/portal/reveal') return { ...summary(previous), token: previous.token }
      if (route === '/portal/rotate') current = { ...previous, token: newToken() }
      else if (route === '/portal/revoke') current = { ...previous, token: null }
      else check(route === '/portal/delete', 'Unknown operation.', 404)
    }
    const next = previous ? providers.flatMap(p => p === previous ? (current ? [current] : []) : [p])
      : [...providers, current]
    config.update({ providers: next })
    events.changed()
    return current ? { ...summary(current), token: current.token } : { removed: true }
  }

  async function handle(req, res) {
    const route = req.url.split('?')[0]
    res.setHeader('x-content-type-options', 'nosniff')
    res.setHeader('cache-control', 'no-store')
    res.setHeader('referrer-policy', 'no-referrer')
    res.setHeader('cross-origin-resource-policy', 'same-origin')
    res.setHeader('content-security-policy', "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    if (route === '/healthz' && ['GET', 'HEAD'].includes(req.method)) {
      return send(res, { name: NAME, status: 'ok', relay: running ? 'online' : 'stopped' })
    }
    if (route === '/v1' || route.startsWith('/v1/')) {
      const { providers, maxInflight, retry } = config.value
      const provider = authenticate(req.headers.authorization, providers)
      if (!provider) {
        res.setHeader('www-authenticate', 'Bearer')
        throw new InputError('A valid RelayDesk Proxy key is required.', 401)
      }
      check(running, 'RelayDesk Proxy is stopped.', 503)
      const busy = meter.inflight >= maxInflight
      const call = meter.begin(req, provider)
      if (busy) {
        call.finish('503 BUSY')
        res.setHeader('retry-after', '1')
        throw new InputError('RelayDesk Proxy is at capacity.', 503)
      }
      try {
        await relay(req, res, { provider, retry, call, signal: shutdown.signal })
      } catch (error) {
        call.finish('RELAY ERR')
        throw error
      }
      return
    }

    check(management(req), 'Use the local portal on 127.0.0.1 or an SSH tunnel.', 403)
    if (req.method === 'POST') return send(res, await edit(route, await body(req)))
    check(req.method === 'GET' || req.method === 'HEAD', 'Method not allowed.', 405)
    if (route === '/' || route === '/portal/') return res.writeHead(302, { location: '/portal' }).end()
    if (route === '/metrics') return send(res, snapshot())
    if (route === '/portal/config') return send(res, settings())
    if (route === '/portal/events' && req.method === 'GET') return events.add(res)
    if (route === '/activity.log') {
      if (req.url.includes('?download')) res.setHeader('content-disposition', 'attachment; filename="relaydesk-activity.jsonl"')
      const data = meter.activity.map(entry => JSON.stringify({ name: NAME, ...entry }) + '\n').join('')
      return send(res, data || (req.url.includes('?download') ? '' : 'No requests yet.\n'), 200, 'text/plain; charset=utf-8')
    }
    const asset = assets.get(route)
    check(asset, 'Not found.', 404)
    res.setHeader('content-security-policy', "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    return send(res, asset.data, 200, asset.type)
  }

  const server = http.createServer({ requestTimeout: 120000, headersTimeout: 15000 }, (req, res) => {
    handle(req, res).catch(error => {
      if (res.headersSent || res.destroyed) return res.destroy()
      if (!req.complete) res.setHeader('connection', 'close')
      const expected = error instanceof InputError
      if (!expected) console.error(NAME, 'Request failed', error.code || error.name)
      send(res, { error: { type: 'relay_error', message: expected ? error.message :
        'RelayDesk Proxy could not complete the operation.' } }, expected ? error.status : 500)
    })
  })
  return {
    server, address,
    close() {
      shutdown.abort()
      events.close()
      return new Promise(resolve => {
        const force = setTimeout(() => server.closeAllConnections(), 5000).unref()
        server.close(() => { clearTimeout(force); resolve() })
      })
    },
  }
}
