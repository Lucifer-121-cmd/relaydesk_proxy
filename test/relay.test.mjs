import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { DEFAULT_RETRY, relay } from '../src/relay.mjs'

async function listen(t, handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${server.address().port}`
}

async function harness(t, handler, settings = {}) {
  const requests = [], calls = []
  const shutdown = new AbortController()
  const upstream = await listen(t, async (req, res) => {
    const parts = []
    for await (const chunk of req) parts.push(chunk)
    requests.push({ url: req.url, method: req.method, headers: req.headers, body: Buffer.concat(parts) })
    await handler(res, requests.length, req)
  })
  const retry = { maxWaitMs: 2500, maxRetries: 4, baseDelayMs: 1, maxDelayMs: 10,
    timeoutMs: 1000, heartbeatMs: 0, ...settings }
  const address = await listen(t, (req, res) => {
    const log = { attempts: 0, received: 0, results: [], retries: [] }
    calls.push(log)
    const call = {
      model(name) { log.model = name },
      attempt() { log.attempts++ },
      retry(cause, delay, detail) { log.retries.push({ cause, delay, detail }) },
      received() { log.received++ },
      finish(status) { log.results.push(status) },
    }
    return relay(req, res, {
      provider: { baseUrl: upstream + '/openai/v1/', apiKey: 'provider-secret' },
      retry, call, signal: shutdown.signal,
    })
  })
  const send = (body, path = '/responses', signal) => fetch(address + '/v1' + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', authorization: 'Bearer client-secret',
      'x-api-key': 'client-secret', cookie: 'do-not-forward', 'openai-beta': 'responses=v1',
      'idempotency-key': 'repeat-me',
    },
    body, signal,
  })
  return { send, address, requests, calls, shutdown }
}

test('replays exact body, URL and API headers through 429, 503, 529 and queue errors', async t => {
  const body = '{\n "model" : "gpt-example", "reasoning":{"effort":"high"}, "tools": [], "input":"☁️", "top_p":0.900 }\n'
  const response = '{"output":"gateway_queue_full and rate_limit_exceeded are ordinary words"}'
  const { send, requests, calls } = await harness(t, (res, n) => {
    res.setHeader('content-type', 'application/json')
    if (n === 1) res.writeHead(429, { 'retry-after': '0.035' }).end('{}')
    else if (n === 2) res.writeHead(503).end('{"error":{"code":"gateway_queue_full"}}')
    else if (n === 3) res.writeHead(529).end('busy')
    else if (n === 4) res.end('{"error":{"type":"rate_limit_exceeded"}}')
    else res.writeHead(200, { 'x-request-id': 'upstream-id', 'set-cookie': 'never' }).end(response)
  })
  const result = await send(body, '/responses?flag=a%2Fb&flag=two+words')
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('x-request-id'), 'upstream-id')
  assert.equal(result.headers.has('set-cookie'), false)
  assert.equal(await result.text(), response)
  assert.equal(requests.length, 5)
  for (const request of requests) {
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/openai/v1/responses?flag=a%2Fb&flag=two+words')
    assert.deepEqual(request.body, Buffer.from(body))
    assert.equal(request.headers.authorization, 'Bearer provider-secret')
    assert.equal(request.headers['openai-beta'], 'responses=v1')
    assert.equal(request.headers['idempotency-key'], 'repeat-me')
    assert.equal(request.headers['x-api-key'], undefined)
    assert.equal(request.headers.cookie, undefined)
  }
  assert.equal(calls[0].model, 'gpt-example')
  assert.deepEqual(calls[0].retries.map(x => x.cause), [
    'rate_limit_exceeded', 'gateway_queue_full', 'upstream_5xx', 'rate_limit_exceeded',
  ])
  assert.equal(calls[0].retries[0].delay, 35)
  assert.equal(calls[0].received, 1)
  assert.deepEqual(calls[0].results, ['200 OK'])
})

const streaming = '{"model":"model","stream":true}'
const created = 'event: response.created\r\ndata: {"type":"response.created","id":"first"}\r\n\r\n'
const delta = 'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta",\r\ndata: "delta":"☁️"}\r\n\r\n'
const completed = 'event: response.completed\ndata: {"type":"response.completed"}\n\n'
const sse = { 'content-type': 'text/event-stream' }

test('keeps SSE alive across pre-token EOF and an in-band queue error, hides failed handshakes', async t => {
  const success = created.replace('first', 'final') + delta + completed
  const { send, calls } = await harness(t, async (res, n) => {
    res.writeHead(200, sse)
    if (n === 1) {
      res.write(': ping\n\n' + created)
      await sleep(45)
      return res.end('data: {"part')
    }
    if (n === 2) return res.end(created + 'event: error\ndata: {"code":"gateway_queue_full"}\n\n')
    const bytes = Buffer.from(success)
    for (let i = 0; i < bytes.length; i++) {
      res.write(bytes.subarray(i, i + 1))
      if (bytes[i] === 13 || bytes[i] === 226) await sleep(1)
    }
    res.end()
  }, { heartbeatMs: 10 })
  const response = await send(streaming)
  const text = await response.text()
  assert.match(text, /^: RelayDesk Proxy waiting\n\n/)
  assert.equal(text.replaceAll(': RelayDesk Proxy waiting\n\n', ''), success)
  assert.deepEqual(calls[0].retries.map(x => x.cause), ['stream', 'gateway_queue_full'])
  assert.equal(calls[0].received, 1)
  assert.deepEqual(calls[0].results, ['200 OK'])
})

test('role-only chat delta is not a token, compressed event stream is decoded', async t => {
  const role = 'data: {"id":"bad","choices":[{"delta":{"role":"assistant","content":""}}]}\n\n'
  const answer = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n'
  const { send, calls } = await harness(t, (res, n) => {
    if (n === 1) return res.writeHead(200, sse).end(role)
    res.writeHead(200, { ...sse, 'content-encoding': 'gzip' }).end(gzipSync(answer))
  })
  const response = await send(streaming, '/chat/completions')
  assert.equal(await response.text(), answer)
  assert.equal(calls[0].attempts, 2)
  assert.deepEqual(calls[0].results, ['200 OK'])
})

test('after content starts a broken stream gets one complete error frame and no replay', async t => {
  const { send, calls } = await harness(t, res => {
    res.writeHead(200, sse).end(delta + 'data: {"partial')
  })
  const text = await (await send(streaming)).text()
  assert.ok(text.startsWith(delta))
  const tail = text.slice(delta.length)
  assert.match(tail, /^event: error\ndata: [^\n]+\n\n$/)
  assert.equal(JSON.parse(tail.split('data: ')[1]).type, 'error')
  assert.equal(calls[0].attempts, 1)
  assert.deepEqual(calls[0].results, ['STREAM ERR'])
})

test('timeouts and connection resets before any response are retryable', async t => {
  const { send, calls } = await harness(t, (res, n) => {
    if (n === 1) return res.destroy()
    if (n === 2) return
    if (n === 3) return res.writeHead(200, sse).write(created)
    res.writeHead(200, sse).end(completed)
  }, { timeoutMs: 70 })
  assert.equal(await (await send(streaming)).text(), completed)
  assert.deepEqual(calls[0].retries.map(r => r.cause), ['network', 'timeout', 'timeout'])
  assert.deepEqual(calls[0].results, ['200 OK'])
})

test('permanent upstream errors pass through, retry limits and Retry-After are enforced', async t => {
  const { send, calls } = await harness(t, (res, n) => {
    if (n === 1) return res.writeHead(400).end('{"error":{"code":"invalid_request_error"}}')
    if (n === 2) return res.writeHead(429, { 'retry-after': new Date(Date.now() + 60000).toUTCString() }).end()
    res.writeHead(503).end('overloaded')
  }, { maxRetries: 1 })
  const invalid = await send('{}')
  assert.equal(invalid.status, 400)
  assert.equal(await invalid.text(), '{"error":{"code":"invalid_request_error"}}')
  const delayed = await send('{}')
  assert.equal(delayed.status, 429)
  assert.ok(delayed.headers.get('retry-after'))
  assert.equal((await delayed.json()).error.code, 'rate_limit_exceeded')
  const overloaded = await send('{}')
  assert.equal(overloaded.status, 503)
  assert.deepEqual(calls.map(c => c.attempts), [1, 1, 2])
  assert.deepEqual(calls[2].results, ['503 Service Unavailable'])
})

test('deadline applies to an open handshake with heartbeats', async t => {
  const { send, calls } = await harness(t, res => res.writeHead(200, sse).write(created),
    { maxWaitMs: 80, heartbeatMs: 8 })
  const text = await (await send(streaming)).text()
  assert.match(text, /event: error\ndata: .*"code":"timeout".*\n\n$/)
  assert.doesNotMatch(text, /response.created/)
  assert.deepEqual(calls[0].results, ['STREAM ERR'])
})

test('client disconnection interrupts backoff, concurrent traffic remains independent', async t => {
  const { send, calls } = await harness(t, (res, n) => {
    if (n === 1) return res.writeHead(503, { 'retry-after': '1' }).end()
    res.end('{}')
  }, { heartbeatMs: 12 })
  const controller = new AbortController()
  await send(streaming, '/responses', controller.signal)
  controller.abort()
  assert.equal(await (await send('{}')).text(), '{}')
  for (let i = 0; i < 30 && !calls[0].results.length; i++) await sleep(5)
  assert.deepEqual(calls.map(c => c.results), [['CLIENT GONE'], ['200 OK']])
  assert.deepEqual(calls.map(c => c.attempts), [1, 1])
})

test('enforces body size and supports opaque bytes on other v1 endpoints', async t => {
  const payload = Buffer.from([0, 1, 2, 255, 254])
  const { address, send, requests } = await harness(t, res => {
    res.writeHead(201, { 'content-type': 'application/octet-stream' }).end(payload)
  }, { maxBodyBytes: 5 })
  assert.equal((await send('012345')).status, 413)
  const result = await fetch(address + '/v1/files', { method: 'PUT', body: payload })
  assert.equal(result.status, 201)
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), payload)
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0].body, payload)
})

test('request paths stay relative to the configured provider and reject traversal', async t => {
  const { address, requests } = await harness(t, res => res.end('{}'))
  const raw = async path => {
    const request = http.get(address, { path })
    const [response] = await once(request, 'response')
    response.resume()
    return response.statusCode
  }
  for (const path of ['/v1/../models', '/v1/%2E%2e/models', '/v1/a%2F..%2Fstatus', '/v1/%5Cdata']) {
    assert.equal(await raw(path), 400)
  }
  assert.equal(await raw('/v1//other-host/models?next=..'), 200)
  assert.deepEqual(requests.map(r => r.url), ['/openai/v1//other-host/models?next=..'])
})

test('retries truncated JSON, leaves permanent validation errors unchanged', async t => {
  const validation = '{"error":{"code":"invalid_request_error","message":"Value must be between 429 and 500"}}'
  const { send, calls } = await harness(t, (res, n) => {
    res.setHeader('content-type', 'application/json')
    if (n === 1) return res.end('{"output":')
    if (n === 2) return res.end('{"code":"gateway_queue_full"}')
    res.writeHead(422).end(validation)
  })
  const response = await send('{}')
  assert.equal(response.status, 422)
  assert.equal(await response.text(), validation)
  assert.deepEqual(calls[0].retries.map(r => r.cause), ['network', 'gateway_queue_full'])
})

test('a pre-token socket reset is hidden and a permanent stream error is preserved', async t => {
  const failure = 'event: error\ndata: {"type":"error","code":"invalid_request_error"}\n\n'
  const { send, calls } = await harness(t, async (res, n) => {
    res.writeHead(200, sse)
    if (n === 1) {
      res.write(created + 'data: {')
      await sleep(20)
      res.destroy()
    } else {
      res.end(failure)
    }
  })
  assert.equal(await (await send(streaming)).text(), failure)
  assert.equal(calls[0].attempts, 2)
  assert.deepEqual(calls[0].retries.map(r => r.cause), ['stream'])
  assert.deepEqual(calls[0].results, ['STREAM ERR'])
})

test('server shutdown cancels an in-flight upstream and settles telemetry exactly once', async t => {
  const { send, calls, shutdown } = await harness(t, res => res.writeHead(200, sse).write(created),
    { heartbeatMs: 8 })
  const response = await send(streaming)
  shutdown.abort()
  assert.match(await response.text(), /event: error\ndata: .*stopping/)
  assert.deepEqual(calls[0].results, ['STOPPED'])
  assert.equal(calls[0].received, 0)
})

test('a committed stream can outlive its initial retry budget', async t => {
  const { send, calls } = await harness(t, async res => {
    res.writeHead(200, sse).write(delta)
    await sleep(170)
    res.end(completed)
  }, { maxWaitMs: 115, maxRetries: DEFAULT_RETRY.maxRetries })
  assert.equal(await (await send(streaming)).text(), delta + completed)
  assert.deepEqual(calls[0].results, ['200 OK'])
})

test('over-limit chunked requests never reach the upstream', async t => {
  const { address, requests } = await harness(t, res => res.end(), { maxBodyBytes: 3 })
  const request = http.request(address + '/v1/files', { method: 'POST' })
  request.write('a')
  request.end('bcd')
  const [response] = await once(request, 'response')
  response.resume()
  assert.equal(response.statusCode, 413)
  assert.equal(requests.length, 0)
})

test('bare gateway overload codes with HTTP 200 trigger retries without matching answer text', async t => {
  const { send, calls } = await harness(t, (res, n) => {
    res.setHeader('content-type', 'text/plain')
    res.end(n === 1 ? 'gateway_queue_full\n' : n === 2 ? 'rate_limit_exceeded' : 'Explain rate_limit_exceeded')
  })
  assert.equal(await (await send('{}')).text(), 'Explain rate_limit_exceeded')
  assert.deepEqual(calls[0].retries.map(row => row.cause), ['gateway_queue_full', 'rate_limit_exceeded'])
})

test('an explicit failure after the first token is forwarded exactly once', async t => {
  const failure = 'event: response.failed\ndata: {"type":"response.failed","response":{"error":{"code":"gateway_queue_full"}}}\n\n'
  const { send, calls } = await harness(t, res => res.writeHead(200, sse).end(delta + failure))
  assert.equal(await (await send(streaming)).text(), delta + failure)
  assert.equal(calls[0].attempts, 1)
  assert.deepEqual(calls[0].results, ['STREAM ERR'])
})
