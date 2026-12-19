import { $, icon, node, sample, stats, speed, seconds, time, decorations } from './charts.js'

document.querySelectorAll('[data-icon]').forEach(el => el.replaceWith(icon(el.dataset.icon)))
decorations()
const example = sample()
const drawer = $('drawer')
let live, data, paused, preview, boot, toastTimeout, providers = [], currentId, busy = false
let clientKey = ''
const text = (id, value) => { $(id).textContent = value }
function toast(message) {
  const tip = $('toast')
  const parent = drawer.open ? drawer : document.body
  parent.append(tip)
  tip.textContent = message
  tip.hidden = false
  clearTimeout(toastTimeout)
  toastTimeout = setTimeout(() => { tip.hidden = true }, 3200)
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); toast('Copied to clipboard') }
  catch { toast('Clipboard unavailable. Select the text to copy it manually.') }
}
async function api(route, body) {
  const result = await fetch('/portal/' + route, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json', 'x-relaydesk': '1' } : {},
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000),
  })
  const response = await result.json()
  if (!result.ok) throw new Error(response.error.message)
  return response
}
function elapsed() {
  const s = Math.max(0, Math.floor((Date.now() - boot) / 1000))
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':')
}
const labels = {
  gateway_queue_full: 'Queue full', rate_limit_exceeded: 'Rate limit', upstream_5xx: 'Upstream 5xx',
  network: 'Connection lost', timeout: 'Timeout', stream: 'Stream ended early',
}
function pushback(row) {
  const values = Object.entries(row.causes).map(([key, n]) => labels[key] + ' ×' + n)
  return values.join(' · ') || '–'
}
function renderTape() {
  const source = paused || data
  if (!source) return
  const search = $('search').value.trim().toLowerCase()
  const filter = $('filter').value
  const rows = [...source.queue, ...source.activity].filter(row => {
    if (search && ![row.model, row.path, row.status, pushback(row), ...Object.keys(row.causes)]
      .join(' ').toLowerCase().includes(search)) return false
    if (filter === 'direct') return row.ok && row.tries === 1
    if (filter === 'retried') return row.tries > 1
    if (filter === 'interrupted') return row.ok === false
    if (filter === 'inflight') return row.ok === undefined
    return true
  })
  const fragment = document.createDocumentFragment()
  for (const row of rows) {
    const tr = node('tr')
    const request = node('td', row.model || row.path)
    if (row.model) request.append(node('small', row.path.replace(/^\/v1\//, '/')))
    request.title = request.textContent
    const tries = node('td')
    tries.append(node('span', '×' + row.tries, 'tries' + (row.tries > 1 ? ' more' : '')))
    const status = node('td')
    status.append(node('span', row.status, 'status' + (row.ok === undefined ? '' : row.ok ? ' ok' : ' bad')))
    const detail = node('td', pushback(row))
    detail.title = row.detail || detail.textContent
    const duration = node('td', seconds(row.durationMs ?? Math.max(0, live.now - row.time)))
    if (row.ok === undefined && !paused) duration.dataset.started = row.time
    tr.append(node('td', time(row.time)), request, tries, detail, duration, status)
    fragment.append(tr)
  }
  document.querySelector('tbody').replaceChildren(fragment)
  $('empty').hidden = !!rows.length
  text('empty', search || filter !== 'all' ? 'No calls match these filters.' :
    live.providerCount ? 'Your next request will appear here.' : 'Add a provider to start relaying requests.')
}
function play(pausing) {
  paused = pausing ? data : null
  const label = pausing ? 'Resume activity tape' : 'Pause activity tape'
  $('pause').title = label
  $('pause').setAttribute('aria-label', label)
  $('pause').replaceChildren(icon(pausing ? 'player-play' : 'player-pause'))
  renderTape()
}
function setPreview(value) {
  preview = value
  try { localStorage.setItem('relaydesk.live', String(!value)) } catch { /* Storage disabled. */ }
  play(false)
  render(live)
}
function render(snapshot) {
  const previous = live
  const wasSample = preview
  live = snapshot
  if (live.providerCount || live.activity.length || live.inflight || !live.running) {
    if (preview) play(false)
    preview = false
  } else if (preview === undefined) {
    try { preview = localStorage.getItem('relaydesk.live') !== 'true' }
    catch { preview = false }
  }
  data = preview ? example : live
  boot = Date.now() - (live.now - live.startedAt)
  $('state').classList.toggle('online', live.running)
  $('state').lastElementChild.textContent = live.running ? 'Online' : 'Stopped'
  text('listen', new URL(live.endpoint).host)
  text('pid', 'PID ' + live.pid)
  text('power-text', live.running ? 'Stop relay' : 'Start relay')
  $('power').classList.toggle('starting', !live.running)
  $('power').disabled = $('autostart').disabled = false
  text('uptime', elapsed())
  $('autostart').setAttribute('aria-checked', String(live.autostart))
  $('preview').hidden = !!(live.providerCount || live.activity.length || live.inflight || !live.running)
  $('preview').setAttribute('aria-pressed', String(preview))
  $('preview').title = preview ? 'Show live metrics' : 'Preview sample traffic'
  $('live').classList.toggle('offline', !live.running)
  $('live').querySelector('strong').textContent = live.running ? 'Live' : 'Stopped'
  $('live').lastElementChild.textContent = preview ? '' : live.inflight + ' call' + (live.inflight === 1 ? '' : 's') + ' holding now'
  $('live').hidden = !!preview
  const update = previous?.activity[0]?.id !== live.activity[0]?.id || live.inflight || previous?.inflight ||
    previous?.providerCount !== live.providerCount || !previous || previous === snapshot || previous.running !== live.running
  if (update || wasSample !== preview) {
    stats(data)
    if (!paused) renderTape()
  }
}
const events = new EventSource('/portal/events')
events.onmessage = e => render(JSON.parse(e.data))
events.onerror = () => {
  $('live').hidden = false
  $('live').classList.add('offline')
  $('live').querySelector('strong').textContent = 'Reconnecting'
  $('live').lastElementChild.textContent = ''
  $('state').classList.remove('online')
  $('state').lastElementChild.textContent = 'Offline'
  $('power').disabled = $('autostart').disabled = true
  if (!data) text('empty', 'Unable to reach RelayDesk Proxy. Reconnecting…')
}
setInterval(() => {
  if (!live || events.readyState !== EventSource.OPEN) return
  text('uptime', elapsed())
  if (!paused) document.querySelectorAll('[data-started]').forEach(el => {
    el.textContent = seconds(Math.max(0, Date.now() - boot + live.startedAt - Number(el.dataset.started)))
  })
}, 1000)
$('filter').onchange = $('search').oninput = renderTape
$('window').onchange = () => data && speed(data.activity)
new ResizeObserver(() => data && speed(data.activity)).observe($('chart'))
$('pause').onclick = () => play(!paused)
$('preview').onclick = () => setPreview(!preview)
$('health-copy').onclick = () => copy(location.origin + '/healthz')
async function changeState(button, patch) {
  button.disabled = true
  try {
    render(await api('state', patch))
    if ('running' in patch) toast(patch.running ? 'Relay started' : 'Relay stopped. Active calls will finish.')
    else toast(patch.autostart ? 'Autostart enabled' : 'Autostart disabled')
  } catch (error) { toast(error.message) }
  finally { button.disabled = false }
}
$('power').onclick = () => changeState($('power'), { running: !live.running })
$('autostart').onclick = () => changeState($('autostart'), { autostart: !live.autostart })

function menu(show) {
  $('sidebar').classList.toggle('open', show)
  $('shade').hidden = !show
  $('menu').setAttribute('aria-expanded', String(show))
  document.querySelector('main').inert = show
  if (show) $('close-menu').focus()
  else if (matchMedia('(max-width:980px)').matches) $('menu').focus()
}
$('menu').onclick = () => menu(true)
$('close-menu').onclick = $('shade').onclick = () => menu(false)
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('shade').hidden) menu(false) })
matchMedia('(max-width:980px)').addEventListener('change', () => menu(false))

function mask(input, action, label, visible = false) {
  if (input === 'token') {
    $('token').value = !clientKey ? 'Key revoked' : visible ? clientKey : '•'.repeat(24)
    $('show-token').setAttribute('aria-pressed', String(visible))
  } else $(input).type = visible ? 'text' : 'password'
  $(action).replaceChildren(icon(visible ? 'eye-off' : 'eye'))
  $(action).setAttribute('aria-label', (visible ? 'Hide ' : 'Show ') + label)
}
$('view').onclick = () => mask('apiKey', 'view', 'provider key', $('apiKey').type === 'password')
$('show-token').onclick = () => mask('token', 'show-token', 'proxy key', $('show-token').getAttribute('aria-pressed') !== 'true')
function result(message = '', error = false) {
  text('result', message)
  $('result').hidden = !message
  $('result').classList.toggle('error', error)
}
function credentials(provider, visible) {
  $('base').value = live?.endpoint || location.origin + '/v1'
  $('credentials').hidden = false
  clientKey = provider.token || ''
  mask('token', 'show-token', 'proxy key', !provider.token || visible)
  $('token-copy').hidden = $('show-token').hidden = $('revoke').hidden = !provider.token
  $('rotate').lastElementChild.textContent = provider.token ? 'Rotate key' : 'Generate key'
}
function selectProvider(provider, visible = false) {
  currentId = provider?.id
  result()
  const list = $('provider-list')
  list.replaceChildren(...providers.map(item => new Option(item.name + (item.revoked ? ' (revoked)' : ''), item.id)))
  if (!provider) list.append(new Option('New provider', ''))
  list.value = currentId || ''
  document.querySelector('.provider-nav').hidden = !providers.length
  $('add').disabled = !provider
  text('form-title', provider ? 'Edit upstream' : 'Add provider')
  $('name').value = provider?.name || ''
  $('url').value = provider?.baseUrl || ''
  $('apiKey').value = clientKey = $('token').value = ''
  $('apiKey').required = !provider
  $('apiKey').placeholder = provider ? 'Leave blank to keep the saved key' : 'Enter provider API key'
  mask('apiKey', 'view', 'provider key')
  $('delete').hidden = !provider
  $('credentials').hidden = true
  if (provider) credentials(provider, visible)
}
async function action(task) {
  if (busy) return
  busy = true
  $('drawer-content').inert = true
  try { await task() }
  catch (error) { toast(error.message) }
  finally { busy = false; $('drawer-content').inert = false }
}
async function reload(id, updated) {
  const cfg = await api('config')
  providers = cfg.providers
  const next = id || providers[0]?.id
  const provider = updated || (next && await api('reveal', { id: next }))
  selectProvider(provider, Boolean(updated))
}
function openPanel(config) {
  menu(false)
  action(async () => {
    text('drawer-title', config ? 'Proxy config' : 'Provider keys')
    $('provider-panel').hidden = config
    $('config-panel').hidden = !config
    if (config) {
      const { configPath, ...redacted } = await api('config')
      text('config-path', configPath)
      document.querySelector('pre').textContent = JSON.stringify(redacted, null, 2)
    } else await reload()
    drawer.showModal()
    drawer.scrollTop = 0
  })
}
$('providers').onclick = $('mobile-provider').onclick = () => openPanel(false)
$('config').onclick = () => openPanel(true)
$('config-copy').onclick = () => copy(document.querySelector('pre').textContent)
$('close').onclick = () => drawer.close()
drawer.addEventListener('click', event => {
  if (event.target === drawer && event.clientX < drawer.getBoundingClientRect().left) drawer.close()
})
drawer.onclose = () => {
  clientKey = $('token').value = $('apiKey').value = ''
  if (drawer.contains($('toast'))) $('toast').hidden = true
}
$('add').onclick = () => { selectProvider(); $('name').focus() }
$('provider-list').onchange = event => action(() => reload(event.target.value))
$('base-copy').onclick = () => copy($('base').value)
$('token-copy').onclick = () => copy(clientKey)
const form = $('provider-form')
form.oninput = () => result()
function submit(test) {
  if (!form.reportValidity()) return
  const body = { id: currentId, name: $('name').value, baseUrl: $('url').value, apiKey: $('apiKey').value }
  action(async () => {
    result(test ? 'Testing connection…' : 'Saving provider…')
    try {
      const response = await api(test ? 'test' : 'providers', body)
      if (test) return result('Connected · GET /models returned HTTP ' + response.status)
      await reload(response.id, response)
      if (!drawer.open) { clientKey = $('token').value = ''; return }
      setPreview(false)
      toast('Provider saved')
      $('credentials').scrollIntoView({ block: 'nearest' })
    } catch (err) { result(err.message, true) }
  })
}
form.onsubmit = e => { e.preventDefault(); submit(false) }
$('test').onclick = () => submit(true)

for (const operation of ['rotate', 'revoke', 'delete']) {
  $(operation).onclick = () => {
    const label = $(operation).textContent.trim()
    const confirm = $('confirm')
    text('confirm-title', label + '?')
    confirm.querySelector('p').textContent = operation === 'delete' ? 'This removes the provider and its proxy key. This cannot be undone.' :
      operation === 'rotate' && $('revoke').hidden ? 'A new key will be created for this provider.' :
      'The current key will immediately stop working for new calls. Update any clients that use it.'
    text('accept', label)
    $('accept').onclick = () => {
      confirm.close()
      action(async () => {
        const response = await api(operation, { id: currentId })
        if (operation === 'delete') await reload()
        else await reload(currentId, response)
        if (!drawer.open) clientKey = $('token').value = ''
        toast(operation === 'delete' ? 'Provider deleted' : operation === 'rotate' ? 'New key generated' : 'Key revoked')
      })
    }
    $('cancel').onclick = () => confirm.close()
    confirm.showModal()
  }
}
