#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { once } from 'node:events'
import { parseArgs } from 'node:util'
import { NAME, check, defaultPath, loopback, numeric, openConfig, privateFile } from './config.mjs'
import { createService } from './server.mjs'

async function main() {
  const { values } = parseArgs({ options: {
    host: { type: 'string' }, port: { type: 'string' }, config: { type: 'string' },
    headless: { type: 'boolean' }, 'log-file': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    console.log(`${NAME} · A calm front desk for a moody upstream.

Usage: relaydesk-proxy [options]
  --host ADDRESS     RELAYDESK_HOST       Default 127.0.0.1
  --port NUMBER      RELAYDESK_PORT       Default 20570
  --config PATH      RELAYDESK_CONFIG     Default ${defaultPath}
  --headless         RELAYDESK_HEADLESS   Suppress interactive terminal activity
  --log-file PATH    RELAYDESK_LOG_FILE   Append JSONL activity (0600)
  --help, -h         Print this help

The portal is always loopback-only. Remote API binds require a trusted network and TLS.`)
    return
  }

  const env = process.env
  const configPath = path.resolve(values.config ?? env.RELAYDESK_CONFIG ?? defaultPath)
  const config = openConfig(configPath)
  const host = values.host ?? env.RELAYDESK_HOST ?? config.value.host
  check(/^[a-zA-Z0-9.:-]{1,255}$/.test(host), 'Invalid bind host.')
  const port = numeric(Number(values.port ?? env.RELAYDESK_PORT ?? config.value.port), 'Port', 1, 65535)
  const headless = values.headless || /^(true|yes|1)$/i.test(env.RELAYDESK_HEADLESS || '')
  const logPath = values['log-file'] ?? env.RELAYDESK_LOG_FILE
  let output, droppedLogs = 0
  if (logPath) {
    check(path.resolve(logPath) !== configPath, 'Use separate paths for config and log.')
    const fd = privateFile(path.resolve(logPath), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND)
    check(fs.fstatSync(fd).ino !== fs.statSync(configPath).ino, 'Use separate paths for config and log.')
    output = fs.createWriteStream(logPath, { fd })
    output.on('error', err => console.error(NAME, 'Activity log disabled', err.code))
  }
  function log(entry) {
    const line = JSON.stringify(entry)
    if (output && !output.destroyed) {
      if (output.writableLength < 4 * 1024 * 1024) {
        output.write(line + '\n')
        if (droppedLogs) console.warn(NAME, 'Log writer caught up. Skipped entries', droppedLogs)
        droppedLogs = 0
      } else if (++droppedLogs === 1) {
        console.warn(NAME, 'Activity log is stalled. Skipping entries until the writer catches up.')
      }
    }
    if (!headless && process.stdout.isTTY) console.log(line)
  }

  if (!loopback(host)) console.warn(`WARNING: ${NAME} is binding to ${host} outside loopback.
The HTTP API exposes keys and prompts in transit. Restrict access and use TLS or a private tunnel.
Management requires a loopback connection. Do not publish the portal via a reverse proxy.`)

  const service = createService({ config, host, configPath, log })
  service.server.listen(port, host)
  await once(service.server, 'listening')
  const url = service.address()
  console.log(`
${NAME}  ·  A calm front desk for a moody upstream.
  Proxy       ${url}/v1
  Web Portal  ${loopback(host) || ['0.0.0.0', '::'].includes(host) ? url + '/portal' : 'Unavailable on a non-loopback interface'}
  Health      ${url}/healthz
  Config      ${configPath}
  Relay       ${config.value.autostart ? 'Online' : 'Stopped'}  ·  ${config.value.providers.length} provider(s)
`)
  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    console.log(NAME, 'stopping')
    await service.close()
    output?.end()
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

main().catch(err => {
  console.error(NAME, err.message)
  process.exitCode = 1
})
