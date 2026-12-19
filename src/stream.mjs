// HTTP retry decisions depend on the provider's error envelope. Never search a
// successful completion for error words, which could be part of the answer.
export function errorCause(error) {
  const fields = [error?.code, error?.type, error?.status, error?.status_code]
  const codes = fields.filter(v => typeof v === 'string' || typeof v === 'number').join(' ')
  const message = typeof error === 'string' ? error : error?.message
  const text = typeof message === 'string' ? codes + ' ' + message : codes
  if (/gateway_queue_full|queue[ _-](is )?full\b/i.test(text)) return 'gateway_queue_full'
  if (/rate[ _-]?limit(ed|[ _-]exceeded|[ _-]error)?\b/i.test(text) || /\b429\b/.test(codes)) return 'rate_limit_exceeded'
  if (/\btimeout\b|timed out/i.test(text)) return 'timeout'
  if (/server_error|temporarily unavailable|overloaded/i.test(text) || /\b5\d\d\b/.test(codes)) return 'upstream_5xx'
}

export class Pushback extends Error {
  constructor(cause, status = cause === 'rate_limit_exceeded' ? 429 : cause === 'timeout' ? 504 : 502) {
    super(cause)
    this.reason = cause
    this.status = status
  }
}

export function errorFrame(code, message) {
  const body = JSON.stringify({ type: 'error', code, message, error: { code, message } })
  return `event: error\ndata: ${body}\n\n`
}

// Preserve original bytes (including CRLF and multi-line data). A connection
// can break anywhere in a delimiter or UTF-8 codepoint. Keep the last partial
// frame private and avoid repeatedly copying an expanding buffer.
async function* frames(source) {
  const parts = []
  let bytes = 0, empty = true, cr = false, boundary = false
  function append(part) {
    if (!part.length) return
    bytes += part.length
    if (bytes > 16 * 1024 * 1024) throw new RangeError('Oversized SSE event')
    parts.push(part)
  }
  function take() {
    const frame = parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes)
    bytes = 0
    parts.length = 0
    return frame
  }
  for await (const chunk of source) {
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      const byte = chunk[i]
      if (cr) {
        cr = false
        if (boundary) {
          const end = byte === 10 ? i + 1 : i
          append(chunk.subarray(start, end))
          yield take()
          start = end
        }
        if (byte === 10) continue
      }
      if (byte === 13 || byte === 10) {
        boundary = empty
        empty = true
        cr = byte === 13
        if (boundary && !cr) {
          append(chunk.subarray(start, i + 1))
          yield take()
          start = i + 1
        }
      } else {
        empty = false
      }
    }
    append(chunk.subarray(start))
  }
  if (cr && boundary) yield take()
}

const prelude = new Set([
  'ping', 'keepalive', 'response.created', 'response.queued', 'response.in_progress',
  'response.output_item.added', 'response.content_part.added',
  'response.reasoning_summary_part.added',
])
const terminal = new Set(['response.completed', 'response.incomplete', 'response.done'])
const failure = new Set(['error', 'response.error', 'response.failed', 'response.cancelled'])

function inspect(frame) {
  let event = ''
  const data = []
  for (const line of frame.toString('utf8').replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
  }
  const text = data.join('\n').trim()
  if (text === '[DONE]') return { done: true }
  let value
  if (text.startsWith('{') || text.startsWith('[')) {
    try { value = JSON.parse(text) } catch { throw new Pushback('stream') }
  }
  const type = value?.type || event
  const explicit = errorCause({ code: value?.code, type })
  if (failure.has(type) || failure.has(event) || value?.error || explicit) {
    const error = value?.response?.error ?? value?.error ?? value ?? text
    const permanent = /invalid_request|invalid_api_key|authentication|unauthorized|forbidden|insufficient_quota|not_found|content_filter|context_length|cancelled/i
    return {
      failed: true,
      reason: errorCause(error) ?? explicit ?? (permanent.test([type, error?.code, error?.type].join(' ')) ? null : 'stream'),
    }
  }
  if (terminal.has(type)) return { terminal: true }
  if (!text || prelude.has(type) || value?.delta === '') return { hold: true }
  if (Array.isArray(value?.choices)) {
    // Chat may emit an empty role delta before any text or tool call.
    const useful = value.choices.some(choice => choice?.finish_reason || choice?.text ||
      Object.entries(choice?.delta ?? {}).some(([key, v]) => key !== 'role' && !!v))
    return { hold: !useful }
  }
  return {}
}

export async function forwardEvents(source, write, needsTerminal) {
  let started = false, completed = false, buffered = 0
  const pending = []
  try {
    for await (const frame of frames(source)) {
      const event = inspect(frame)
      if (event.failed && !started && event.reason) throw new Pushback(event.reason)
      if (!started && event.hold) {
        buffered += frame.length
        if (buffered > 2 * 1024 * 1024 || pending.length >= 4096) throw new RangeError('Oversized SSE prelude')
        pending.push(frame)
        continue
      }
      if (!started) {
        started = true
        for (const saved of pending) await write(saved)
        pending.length = 0
      }
      await write(frame)
      if (event.failed) return false
      if (event.done) return true
      if (event.terminal) completed = true
    }
  } catch (error) {
    // A reset after the terminal event cannot invalidate an already complete answer.
    if (!completed) throw error
  }
  if (!started || (needsTerminal && !completed)) throw new Pushback('stream')
  return true
}
