import http from 'node:http'
import https from 'node:https'
import { once } from 'node:events'
import { finished } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { createGunzip, createBrotliDecompress, createInflate } from 'node:zlib'
import { errorCause, errorFrame, forwardEvents, Pushback } from './stream.mjs'

export const DEFAULT_RETRY = Object.freeze({
  maxWaitMs: 1_800_000, maxRetries: 0, baseDelayMs: 500, maxDelayMs: 30_000,
  timeoutMs: 120_000, heartbeatMs: 12_000, maxBodyBytes: 32 * 1024 * 1024,
})

const blockedHeaders = [
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
  'host', 'content-length', 'expect', 'authorization', 'cookie', 'set-cookie',
  'x-api-key', 'api-key', 'x-auth-token', 'origin', 'referer', 'forwarded',
  'content-security-policy', 'clear-site-data', 'service-worker-allowed',
]
const causes = {
  gateway_queue_full: 'gateway queue full',
  rate_limit_exceeded: 'rate limited',
  upstream_5xx: 'upstream 5xx',
  network: 'upstream connection interrupted',
  timeout: 'upstream timeout',
  stream: 'stream ended before a usable response',
}
const eventHeaders = {
  'content-type': 'text/event-stream; charset=utf-8',
  'cache-control': 'no-cache, no-transform',
  'x-accel-buffering': 'no',
}
const httpStatus = code => `${code} ${http.STATUS_CODES[code] || 'Upstream Error'}`

class RelayError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function headers(source) {
  const result = { ...source }
  for (const name of blockedHeaders) delete result[name]
  for (const name of (source.connection || '').split(',')) delete result[name.toLowerCase().trim()]
  for (const name of Object.keys(result)) {
    if (/^(x-forwarded-|access-control-)/.test(name)) delete result[name]
  }
  return result
}

function requestPath(base, url) {
  // Only the configured URL determines the destination, even for unusual input
  // such as //host. Don't re-encode query strings, IDs or repeated parameters.
  const pathname = url.split('?', 1)[0]
  if (!/^\/v1(?:\/|$)/.test(pathname) || url.includes('#') ||
    /\\|%5c|(?:^|\/|%2f)(?:\.|%2e){1,2}(?:\/|%2f|$)/i.test(pathname)) {
    throw new RelayError(400, 'Invalid API path')
  }
  const suffix = url.slice(3)
  const prefix = base.pathname.replace(/\/$/, '')
  return (prefix || (suffix.startsWith('/') ? '' : '/')) + suffix
}

async function readBody(req, limit, signal) {
  if (Number(req.headers['content-length']) > limit) throw new RelayError(413, 'Request body too large')
  const parts = []
  let bytes = 0
  const cancel = () => req.destroy()
  signal.throwIfAborted()
  signal.addEventListener('abort', cancel, { once: true })
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length
      if (bytes > limit) throw new RelayError(413, 'Request body too large')
      parts.push(chunk)
    }
  } finally {
    signal.removeEventListener('abort', cancel)
  }
  return parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes)
}

function metadata(body, req) {
  // Inspection only. The exact same Buffer is used on every attempt.
  const acceptsEvents = req.headers.accept?.includes('text/event-stream')
  if (body.length && !req.headers['content-encoding'] && /json|text\/plain|^$/i.test(req.headers['content-type'] || '')) {
    try {
      const { model, stream } = JSON.parse(body)
      return { model, stream: stream === true || (stream == null && acceptsEvents) }
    } catch { /* Invalid or non-JSON bodies are the upstream's decision. */ }
  }
  return { stream: acceptsEvents }
}

function open(base, options, body, timeoutMs, timeout, signal) {
  const transport = base.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const upstream = transport.request(base, { ...options, signal }, resolve)
    upstream.on('error', reject)
    upstream.once('upgrade', (_response, socket) => {
      socket.destroy()
      reject(new RelayError(502, 'Unexpected protocol upgrade'))
    })
    // Socket timeouts alone don't cover DNS, connection setup, and a provider
    // that dribbles incomplete headers without ever finishing the handshake.
    const handshake = setTimeout(timeout, timeoutMs)
    upstream.once('response', () => clearTimeout(handshake))
    upstream.once('close', () => clearTimeout(handshake))
    upstream.setTimeout(timeoutMs, timeout)
    upstream.end(body)
  })
}

function retryAfter(header) {
  if (!header) return 0
  if (/^\d+(\.\d+)?$/.test(header)) return Math.ceil(Number(header) * 1000)
  const date = Date.parse(header)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0
}

function backoff(retry, number, hint) {
  const ceiling = Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** Math.min(number - 1, 30))
  return Math.max(1, Math.ceil(ceiling * (0.5 + Math.random() * 0.5)), retryAfter(hint))
}

function eventSource(response) {
  const encoding = response.headers['content-encoding']
  if (!encoding || encoding === 'identity') return response
  const decode = new Map([
    ['gzip', createGunzip], ['br', createBrotliDecompress], ['deflate', createInflate],
  ]).get(encoding)
  if (!decode) throw new RelayError(502, 'Unsupported event encoding')
  const decoder = decode()
  response.on('error', error => decoder.destroy(error))
  return response.pipe(decoder)
}

// Probe small JSON responses before committing. Some providers return queue
// errors inside a 200 or 400 envelope. Large or binary downloads stream with
// backpressure instead of accumulating unbounded response buffers.
async function transfer(response, write, expectAnswer) {
  const status = response.statusCode
  const reason = status === 429 ? 'rate_limit_exceeded' : status >= 500 ? 'upstream_5xx' : null
  const type = response.headers['content-type']
  const json = /json/i.test(type) && !response.headers['content-encoding']
  let probe = !type || json || status >= 400 || (expectAnswer && /^text\/plain/i.test(type))
  const parts = []
  let bytes = 0
  for await (const chunk of response) {
    bytes += chunk.length
    if (probe && bytes <= 1024 * 1024) {
      parts.push(chunk)
      continue
    }
    if (reason) throw new Pushback(reason, status)
    if (probe) {
      for (const part of parts) await write(part)
      probe = false
    }
    await write(chunk)
  }
  if (expectAnswer && status === 200 && !bytes) throw new Pushback('network')
  if (!probe && bytes) return
  const body = Buffer.concat(parts)
  let data
  if (body.length && !response.headers['content-encoding']) {
    try { data = JSON.parse(body) } catch {
      if (expectAnswer && status === 200 && json) throw new Pushback('network')
    }
  }
  // Some gateways return a bare error code with HTTP 200. Match only exact
  // codes there, never words inside a successful answer.
  const bare = expectAnswer && !data && body.length < 128 ? body.toString('utf8').trim() : ''
  const bareCode = /^(gateway_queue_full|rate_limit_exceeded)$/i.test(bare) ? bare : undefined
  const error = data?.error ?? data?.response?.error ?? (status >= 400 ? data ?? body.toString('utf8') :
    { code: data?.code ?? bareCode, type: data?.type })
  const cause = errorCause(error) ?? reason
  if (cause) throw new Pushback(cause, reason ? status : undefined)
  await write(body)
}

function sendFailure(res, error) {
  const status = error.status || 502
  const code = error.reason || 'relay_error'
  const message = error instanceof RelayError ? error.message :
    `RelayDesk Proxy exhausted its retry budget (${causes[code] || 'upstream error'})`
  if (res.headersSent) {
    res.write(errorFrame(code, message))
    return 'STREAM ERR'
  }
  if (status === 413 || status === 400) res.setHeader('connection', 'close')
  if (error.retryAfter) res.setHeader('retry-after', error.retryAfter)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.write(JSON.stringify({ error: { type: 'relay_error', code, message } }))
  return httpStatus(status)
}

/**
 * Serve one authenticated /v1 request. The caller selects the provider, checks
 * concurrency and owns telemetry. Heartbeats commit HTTP headers only. Once
 * any answer bytes are released, the request can never be replayed.
 *
 * @param {http.IncomingMessage} req
 * @param {http.ServerResponse} res
 * @param {object} options
 * @param {{baseUrl: string, apiKey: string}} options.provider
 * @param {Partial<typeof DEFAULT_RETRY>} [options.retry] Zero maxRetries or
 *   maxWaitMs disables that bound. Zero heartbeatMs disables SSE heartbeats.
 * @param {{model: Function, attempt: Function, retry: Function, received: Function, finish: Function}} options.call
 * @param {AbortSignal} [options.signal] Server shutdown.
 */
export async function relay(req, res, { provider, retry: settings, call, signal }) {
  const retry = { ...DEFAULT_RETRY, ...settings }
  const client = new AbortController()
  const budget = new AbortController()
  const lifetime = signal ? AbortSignal.any([signal, client.signal]) : client.signal
  const waiting = AbortSignal.any([lifetime, budget.signal])
  const onClose = () => { if (!res.writableFinished) client.abort() }
  req.on('error', onClose)
  res.on('error', onClose)
  res.on('close', onClose)
  let heartbeat, deadline
  let committed = false, events = false, truncated = false
  let outcome = 'CLIENT GONE'

  try {
    const base = new URL(provider.baseUrl)
    const path = requestPath(base, req.url)
    const body = await readBody(req, retry.maxBodyBytes, lifetime)
    const { model, stream } = metadata(body, req)
    if (typeof model === 'string') call.model(model)
    const expectAnswer = req.method === 'POST' && /^\/v1\/(responses|chat\/completions)\/?(?:\?|$)/.test(req.url)
    const options = {
      method: req.method, path,
      headers: {
        ...headers(req.headers),
        authorization: `Bearer ${provider.apiKey}`,
        'accept-encoding': 'identity',
        'content-length': body.length,
      },
    }

    const until = retry.maxWaitMs ? performance.now() + retry.maxWaitMs : Infinity
    if (retry.maxWaitMs) deadline = setTimeout(() => budget.abort(), retry.maxWaitMs)
    if (stream && retry.heartbeatMs) {
      heartbeat = setInterval(() => {
        if (waiting.aborted || res.destroyed || res.writableNeedDrain) return
        if (!res.headersSent) res.writeHead(200, eventHeaders)
        res.write(': RelayDesk Proxy waiting\n\n')
      }, retry.heartbeatMs)
    }

    for (let attempt = 1; ; attempt++) {
      waiting.throwIfAborted()
      events = false
      call.attempt()
      const timeout = new AbortController()
      const stop = AbortSignal.any([waiting, timeout.signal])
      let upstream
      try {
        upstream = await open(base, options, body, retry.timeoutMs, () => timeout.abort(), stop)
        const status = upstream.statusCode
        events = status >= 200 && status < 300 && /^text\/event-stream\b/i.test(upstream.headers['content-type'])
        const write = async chunk => {
          if (!committed) {
            waiting.throwIfAborted()
            clearInterval(heartbeat)
            clearTimeout(deadline)
            if (res.headersSent && !events) {
              throw new RelayError(status >= 400 ? status : 502, `Expected an event stream, received HTTP ${status}`)
            }
            if (!res.headersSent) {
              const outgoing = headers(upstream.headers)
              if (events) {
                delete outgoing['content-encoding']
                Object.assign(outgoing, eventHeaders)
              } else if (upstream.headers['content-length']) {
                outgoing['content-length'] = upstream.headers['content-length']
              }
              res.writeHead(status, outgoing)
            }
            committed = true
            call.received()
          }
          if (chunk.length && !res.write(chunk)) {
            // A stalled downstream must not hold a concurrency slot indefinitely.
            const stall = setTimeout(() => res.destroy(), retry.timeoutMs)
            try { await once(res, 'drain', { signal: lifetime }) }
            finally { clearTimeout(stall) }
          }
        }

        outcome = httpStatus(status)
        if (events) {
          const ok = await forwardEvents(eventSource(upstream), write, expectAnswer)
          if (!ok) outcome = 'STREAM ERR'
        } else {
          await transfer(upstream, write, expectAnswer)
        }
        break
      } catch (error) {
        if (waiting.aborted || committed || error instanceof RelayError) throw error
        if (error instanceof RangeError) throw new RelayError(502, 'Upstream stream buffer limit exceeded')
        const rejection = error instanceof Pushback ? error :
          timeout.signal.aborted ? new Pushback('timeout', 504) :
          new Pushback(events ? 'stream' : 'network')
        rejection.retryAfter = upstream?.headers['retry-after']
        const delay = backoff(retry, attempt, rejection.retryAfter)
        if ((retry.maxRetries && attempt > retry.maxRetries) ||
          delay >= until - performance.now() || delay > 2147483647) throw rejection
        upstream?.destroy()
        call.retry(rejection.reason, delay, causes[rejection.reason])
        await sleep(delay, undefined, { signal: waiting })
      } finally {
        upstream?.destroy()
      }
    }
  } catch (error) {
    if (!client.signal.aborted && !res.destroyed) {
      if (committed && !events) {
        // Ending a partial HTTP body normally would make it look complete.
        truncated = true
        res.destroy()
        outcome = 'STREAM ERR'
      } else {
        const failure = signal?.aborted ? new RelayError(503, 'RelayDesk Proxy is stopping') :
          committed ? new RelayError(502, 'Upstream event stream interrupted after delivery started') :
          budget.signal.aborted ? new Pushback('timeout', 504) : error
        outcome = sendFailure(res, failure)
      }
    }
  } finally {
    clearInterval(heartbeat)
    clearTimeout(deadline)
    if (!res.destroyed) {
      res.end()
      await finished(res, { cleanup: true }).catch(onClose)
    }
    req.off('error', onClose)
    res.off('error', onClose)
    res.off('close', onClose)
    if (signal?.aborted) outcome = 'STOPPED'
    else if (!truncated && (client.signal.aborted || !res.writableFinished)) outcome = 'CLIENT GONE'
    call.finish(outcome)
  }
}
