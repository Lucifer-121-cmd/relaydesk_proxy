export const $ = id => document.getElementById(id)
export const number = n => n.toLocaleString('en-US')
export const time = ms => new Date(ms).toTimeString().slice(0, 8)
export const seconds = ms => (ms / 1000).toFixed(1) + 's'
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('class', 'icon')
  const use = document.createElementNS(svg.namespaceURI, 'use')
  use.setAttribute('href', '/portal/icons.svg#' + name)
  svg.append(use)
  return svg
}
export function node(tag, text, className) {
  const element = document.createElement(tag)
  if (text !== undefined) element.textContent = text
  if (className) element.className = className
  return element
}

// A local, static example is available only before setup. It never enters the
// service's event stream, totals, provider config or downloadable activity log.
export function sample() {
  const delays = [5,7,11,6,18,8,5,14,7,23,10,6,9,17,6,5,12,8,21,14,7,5,9,26,13,8,15,6,19,4.2]
  const retried = new Set([4, 9, 13, 23, 28])
  const now = Date.now()
  const activity = Array.from({ length: 60 }, (_, i) => {
    const index = 29 - (i % 30)
    const retry = retried.has(index)
    const ok = i !== 3
    const ms = Math.round((delays[index] + (i % 5) / 10) * 1000)
    const cause = !ok ? 'stream' : i % 3 ? 'gateway_queue_full' : 'rate_limit_exceeded'
    const tries = !ok ? 3 : retry ? 2 : 1
    return { id: 60 - i, time: now - i * 24000 - 5200, model: i % 4 === 2 ? 'gpt-5.4' : 'gpt-6.3-astra',
      path: i % 4 === 2 ? '/v1/chat/completions' : '/v1/responses', tries, causes: tries > 1 ? { [cause]: tries - 1 } : {},
      durationMs: ms, firstMs: ms, status: ok ? '200 OK' : 'STREAM ERR', ok }
  })
  return { delivered: 1284, dropped: 3, retries: 86, inflight: 3, direct: 1208, retried: 76, queue: [],
    causes: { gateway_queue_full: 52, rate_limit_exceeded: 26, upstream_5xx: 4, network: 2, timeout: 1, stream: 1 },
    history: [1,1,2,2,1,2,1,1,1,2,4,3,3,2,3,3,6,4,3,2,2,1,3,3,2,3,4,3,3,3],
    activity }
}

export function decorations() {
  const waves = document.querySelector('.waves')
  for (let i = 0; i < 34; i++) {
    const path = document.createElementNS(waves.namespaceURI, 'path')
    path.setAttribute('d', `M ${58 + i * 6} 220 C ${145 + i * 2} ${72 - i * 2}, ${235 + i * 5} ${232 - i * 1.7}, ${279 + i * 5} ${75 - i * 3} S 450 -40 450 -40`)
    waves.append(path)
  }
  const orbit = document.querySelector('.orbit')
  for (let i = 0; i < 16; i++) {
    const ellipse = document.createElementNS(orbit.namespaceURI, 'ellipse')
    for (const [key, value] of Object.entries({ cx: 80, cy: 80, rx: 66, ry: 40, transform: 'rotate(' + i * 11.25 + ' 80 80)' })) {
      ellipse.setAttribute(key, value)
    }
    orbit.append(ellipse)
  }
}

function sparkline(history) {
  const data = history.length < 2 ? [0, ...history] : history
  const top = Math.max(1, ...data)
  const points = data.map((n, i) => [i / (data.length - 1) * 192, 70 - n / top * 61])
  const [x, y] = points.at(-1)
  const path = 'M' + points.join(' L')
  // Only numeric coordinates, derived from the service's inflight counters.
  document.querySelector('.spark').innerHTML = `
    <defs>
      <linearGradient id="glow" x2="0" y2="1"><stop stop-color="#b9ff6d" stop-opacity=".22"/><stop offset="1" stop-color="#b9ff6d" stop-opacity="0"/></linearGradient>
      <pattern id="grid" width="24" height="19" patternUnits="userSpaceOnUse"><path d="M0 19V0H24" stroke="#a3b4d4" stroke-opacity=".18" fill="none"/></pattern>
    </defs>
    <rect width="200" height="76" fill="url(#grid)"/>
    <path d="${path} V76 H0Z" fill="url(#glow)"/>
    <path d="${path}" fill="none" stroke="#c5fa6b" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    <circle cx="${x}" cy="${y}" r="8" fill="#c5fa6b" opacity=".17"/>
    <circle cx="${x}" cy="${y}" r="3.5" fill="#c5fa6b"/>`
}

let lastChart
export function speed(entries) {
  const chart = $('chart')
  const size = Number($('window').value)
  const data = entries.filter(row => row.ok).slice(0, size).reverse()
  const labelCount = chart.clientWidth < 400 ? 4 : 6
  const key = JSON.stringify([labelCount, size, data.map(d => [d.time, d.firstMs, d.tries])])
  if (key === lastChart) return
  lastChart = key
  const highest = data.length ? Math.max(...data.map(d => d.firstMs / 1000)) : 30
  const step = [0.25, 0.5, 1, 2, 5, 10].find(n => n * 3 >= highest) || Math.ceil(highest / 15) * 5
  const axis = node('div', undefined, 'axis')
  for (let i = 3; i >= 0; i--) {
    const line = node('div')
    line.append(node('span', i * step + 's'))
    axis.append(line)
  }
  chart.replaceChildren(axis)
  if (!data.length) {
    const text = node('div', undefined, 'chart-empty')
    text.append(node('span', 'Waiting for the first delivery'))
    chart.append(text)
    return
  }
  const bars = node('div', undefined, 'bars')
  const labels = new Set(Array.from({ length: labelCount }, (_, i) =>
    Math.round(i / (labelCount - 1) * (data.length - 1))))
  data.forEach((entry, i) => {
    const ms = entry.firstMs
    const kind = entry.tries > 1 ? 'stripe' : ms < 10000 ? 'fast' : ms < 20000 ? 'mid' : 'slow'
    const bar = node('div', undefined, 'bar ' + kind + (i >= data.length / 2 ? ' right' : ''))
    bar.style.height = Math.max(1, ms / (step * 30)) + '%'
    bar.tabIndex = 0
    bar.setAttribute('role', 'img')
    bar.setAttribute('aria-label', time(entry.time) + ' · ' + seconds(ms) + ' · ×' + entry.tries)
    if (labels.has(i) && (data.length >= 10 || i === 0 || i >= 5 && i === data.length - 1)) {
      bar.append(node('time', time(entry.time).slice(0, 5)))
    }
    bars.append(bar)
  })
  chart.append(bars)
}

export function stats(data) {
  const { delivered, retries, direct, retried, dropped, inflight, causes, activity, history } = data
  const queue = causes.gateway_queue_full
  const limit = causes.rate_limit_exceeded
  for (const [id, n] of Object.entries({ delivered, retries, inflight, dropped, queue, limit, direct, retried,
    interrupted: dropped, 'queue-total': queue, 'limit-total': limit, 'other-total': retries - limit - queue })) {
    $(id).textContent = number(n)
  }
  const total = delivered + dropped
  const segments = [direct, retried, dropped]
  // Keep a visible minimum for rare interruptions, proportionally distribute the rest.
  const extra = segments.filter(Boolean).length * 1.6
  document.querySelectorAll('.meter div').forEach((part, i) => {
    const n = segments[i]
    part.hidden = !n
    part.style.width = n ? (1.6 + n / total * (100 - extra)) + '%' : '0%'
  })
  const recent = [...data.queue, ...activity.slice(0, 30)]
  const pressured = recent.some(r => r.tries > 1 || r.status === 'WAITING')
  const rate = recent.some(r => r.causes.rate_limit_exceeded)
  const full = recent.some(r => r.causes.gateway_queue_full)
  const interrupted = recent.some(r => r.ok === false)
  $('weather-desc').textContent = pressured ? 'Squalls · ' + (rate ? 'rate limiting' : full ? 'queue pressure' : 'upstream delays') :
    interrupted ? 'Unsettled · interrupted calls' : total ? 'Clear · direct delivery' : 'Clear · no traffic yet'
  $('weather-icon').replaceChildren(icon(pressured ? 'cloud-rain' : interrupted ? 'cloud-storm' : 'sun'))
  $('quote').textContent = pressured ? 'A little turbulence, quietly handled.' :
    interrupted ? 'Check the tape for interrupted calls.' : 'All quiet on the upstream.'
  sparkline(history)
  speed(activity)
}
