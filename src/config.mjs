import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { DEFAULT_RETRY } from './relay.mjs'

export const NAME = 'RelayDesk Proxy'
export const defaults = {
  name: NAME, host: '127.0.0.1', port: 20570, autostart: true,
  maxInflight: 32, retry: DEFAULT_RETRY, providers: [],
}
export const defaultPath = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
  'relaydesk-proxy', 'config.json')

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

export function check(valid, message, status) {
  if (!valid) throw new InputError(message, status)
}

export function numeric(value, name, min = 1, max = 2147483647) {
  check(Number.isSafeInteger(value) && value >= min && value <= max, `${name} must be an integer between ${min} and ${max}.`)
  return value
}

export function loopback(host) {
  return ['127.0.0.1', 'localhost', '::1', '[::1]', '::ffff:127.0.0.1'].includes(host)
}

const printable = (value, limit) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= limit && !/[\x00-\x1f\x7f]/.test(value)

export function upstream(input, previous) {
  check(printable(input.name, 80), 'Enter a provider name of up to 80 characters.')
  check(printable(input.baseUrl, 2048) && URL.canParse(input.baseUrl), 'Enter an absolute provider URL.')
  const url = new URL(input.baseUrl)
  check(url.protocol === 'https:' || (url.protocol === 'http:' && loopback(url.hostname)),
    'Use HTTPS for the provider. HTTP is allowed only on loopback.')
  check(!url.username && !url.password && !/[?#]/.test(url.href), 'Remove credentials, queries and fragments from the base URL.')
  const baseUrl = url.href.replace(/\/+$/, '')
  const apiKey = input.apiKey || (previous?.baseUrl === baseUrl ? previous.apiKey : '')
  check(typeof apiKey === 'string' && /^[!-~]{1,8192}$/.test(apiKey),
    'Enter the provider API key. A new URL requires entering the key again.')
  return { name: input.name.trim(), baseUrl, apiKey }
}

export function newToken() {
  return randomBytes(24).toString('hex')
}

export function authenticate(header, providers) {
  const value = /^Bearer ([a-f0-9]{48})$/i.exec(header || '')?.[1]
  if (!value) return
  const key = Buffer.from(value)
  let match
  for (const provider of providers) {
    if (provider.token && timingSafeEqual(key, Buffer.from(provider.token))) match = provider
  }
  return match
}

export function summary({ name, id, baseUrl, token }) {
  return { name, id, baseUrl, revoked: token === null }
}

function validate(input) {
  check(input && typeof input === 'object' && !Array.isArray(input), 'Expected a JSON configuration object.')
  for (const key of Object.keys(input)) check(Object.hasOwn(defaults, key), 'Unknown configuration field.')
  const cfg = { ...defaults, ...input }
  check(cfg.name === NAME, 'Invalid configuration name.')
  check(printable(cfg.host, 255) && /^[a-zA-Z0-9.:-]+$/.test(cfg.host), 'Invalid bind host.')
  numeric(cfg.port, 'Port', 1, 65535)
  numeric(cfg.maxInflight, 'maxInflight', 1, 10000)
  check(typeof cfg.autostart === 'boolean', 'autostart must be true or false.')
  check(cfg.retry && typeof cfg.retry === 'object' && !Array.isArray(cfg.retry), 'Expected retry settings.')
  cfg.retry = { ...DEFAULT_RETRY, ...cfg.retry }
  for (const [key, n] of Object.entries(cfg.retry)) {
    check(Object.hasOwn(DEFAULT_RETRY, key), 'Unknown retry setting.')
    numeric(n, key, ['maxRetries', 'maxWaitMs', 'heartbeatMs'].includes(key) ? 0 : 1)
  }
  check(cfg.retry.maxDelayMs >= cfg.retry.baseDelayMs, 'maxDelayMs must be at least baseDelayMs.')
  check(Array.isArray(cfg.providers) && cfg.providers.length <= 128, 'Expected an array of up to 128 providers.')
  const ids = new Set(), tokens = new Set()
  cfg.providers = cfg.providers.map(item => {
    check(item && /^[\w-]{1,64}$/.test(item.id || '') && typeof item.id === 'string' && !ids.has(item.id),
      'Invalid or duplicate provider ID.')
    ids.add(item.id)
    check(item.token === null || (typeof item.token === 'string' && /^[a-f0-9]{48}$/.test(item.token) &&
      !tokens.has(item.token)), 'Invalid or duplicate proxy token.')
    tokens.add(item.token)
    return { ...upstream(item), id: item.id, token: item.token }
  })
  return cfg
}

// Never truncate the previous config. Replace it only after syncing a private
// sibling file. Updates are synchronous so overlapping portal edits serialize.
function save(file, cfg) {
  const temp = file + '.' + randomUUID() + '.tmp'
  const fd = fs.openSync(temp, 'wx', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify(cfg, null, 2) + '\n')
    fs.fsyncSync(fd)
    fs.renameSync(temp, file)
  } catch (error) {
    try { fs.unlinkSync(temp) } catch {}
    throw error
  } finally {
    fs.closeSync(fd)
  }
}

export function privateFile(file, flags) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const fd = fs.openSync(file, flags | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600)
  try {
    const stat = fs.fstatSync(fd)
    check(stat.isFile() && stat.nlink === 1, 'Config and log must be ordinary files without hard links.')
    fs.fchmodSync(fd, 0o600)
    return fd
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

export function openConfig(file) {
  let cfg, fd
  try {
    fd = privateFile(file, fs.constants.O_RDONLY)
    let input
    try { input = JSON.parse(fs.readFileSync(fd, 'utf8')) }
    catch { throw new InputError('Cannot read configuration. Check the JSON syntax.') }
    cfg = validate(input)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    cfg = validate({})
    save(file, cfg)
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  return {
    get value() { return cfg },
    update(patch) {
      const next = validate({ ...cfg, ...patch })
      save(file, next)
      cfg = next
    },
  }
}
