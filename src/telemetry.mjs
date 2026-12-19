import { NAME } from './config.mjs'

const MAX_ROWS = 250
const counters = () => ({ gateway_queue_full: 0, rate_limit_exceeded: 0, upstream_5xx: 0,
  network: 0, timeout: 0, stream: 0 })

export function telemetry({ changed, log }) {
  let sequence = 0
  const active = new Map()
  const activity = []
  const history = [0]
  const totals = {
    delivered: 0, dropped: 0, retries: 0, direct: 0, retried: 0,
    causes: counters(),
    latency: { under10s: { direct: 0, retried: 0 }, from10to20s: { direct: 0, retried: 0 }, over20s: { direct: 0, retried: 0 } },
  }

  function recordCount() {
    history.push(active.size)
    if (history.length > 48) history.shift()
    changed()
  }

  function begin(req, provider) {
    const start = performance.now()
    const elapsed = () => Math.round(performance.now() - start)
    const clean = value => {
      // Reject overlong metadata as a whole so truncation cannot expose a partial key.
      if (value.length > 256) return '[omitted]'
      return value.replaceAll(provider.token, '[redacted]').replaceAll(provider.apiKey, '[redacted]')
        .replace(/[\x00-\x1f\x7f]/g, '')
    }
    const entry = {
      id: ++sequence, time: Date.now(), path: clean(req.url.split('?')[0]), providerId: provider.id,
      model: '', tries: 0, causes: {}, firstMs: null, status: 'READING',
    }
    active.set(entry.id, entry)
    recordCount()
    return {
      model(name) { entry.model = clean(name) },
      attempt() {
        entry.tries++
        entry.status = 'INFLIGHT'
        delete entry.nextAttemptAt
        changed()
      },
      retry(cause, delay, detail) {
        entry.status = 'WAITING'
        entry.nextAttemptAt = Date.now() + delay
        entry.detail = detail
        entry.causes[cause] = (entry.causes[cause] || 0) + 1
        totals.causes[cause]++
        totals.retries++
        changed()
      },
      received() {
        entry.firstMs = elapsed()
        entry.status = 'SENDING'
        changed()
      },
      finish(status) {
        if (!active.delete(entry.id)) return
        entry.status = status
        delete entry.nextAttemptAt
        entry.durationMs = elapsed()
        entry.ok = /^2\d\d /.test(status)
        if (entry.ok) {
          const method = entry.tries > 1 ? 'retried' : 'direct'
          totals.delivered++
          totals[method]++
          const ms = entry.firstMs ?? entry.durationMs
          totals.latency[ms < 10000 ? 'under10s' : ms < 20000 ? 'from10to20s' : 'over20s'][method]++
        } else {
          totals.dropped++
        }
        activity.unshift(entry)
        if (activity.length > MAX_ROWS) activity.pop()
        recordCount()
        log({ name: NAME, ...entry })
      },
    }
  }

  return {
    begin,
    get inflight() { return active.size },
    get activity() { return activity },
    snapshot() {
      const queue = Array.from(active.values()).reverse()
      return { ...totals, inflight: queue.length, waiting: queue.filter(r => r.status === 'WAITING').length,
        queue, activity, history }
    },
  }
}

// One debounced broadcast per burst. A slow or suspended viewer skips frames
// and catches up on the next full snapshot without an unbounded write queue.
export function feed(snapshot) {
  const viewers = new Set()
  const frame = () => 'data: ' + JSON.stringify(snapshot()) + '\n\n'
  let timer
  const flush = () => {
    if (!viewers.size) return
    const data = frame()
    for (const res of viewers) if (!res.writableNeedDrain) res.write(data)
  }
  const ticker = setInterval(flush, 12000).unref()
  return {
    changed() {
      if (!timer && viewers.size) timer = setTimeout(() => { timer = undefined; flush() }, 160)
    },
    add(res) {
      if (viewers.size >= 32) { res.writeHead(503).end(); return }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-accel-buffering': 'no' })
      res.write('retry: 2500\n' + frame())
      viewers.add(res)
      res.on('close', () => viewers.delete(res))
    },
    close() {
      clearTimeout(timer)
      clearInterval(ticker)
      for (const res of viewers) res.end()
    },
  }
}
