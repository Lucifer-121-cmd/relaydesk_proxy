# RelayDesk Proxy

*A calm front desk for a moody upstream.*

RelayDesk Proxy is a local HTTP relay for Codex and OpenAI-compatible clients. When a provider returns a 429, a 5xx, or drops a stream before the first answer, the relay keeps the client connected and retries the **same request body**. Your model, reasoning effort, tools, prompts, and token limits stay intact.

Run it on a headless Linux server with **Node.js 24+**. The dashboard, fonts, and icons ship with the project. No dependency install, build step, database, or desktop session is required.

[Quick start](#quick-start) · [Client setup](#client-setup) · [Retries](#how-retries-work) · [Configuration](#configuration) · [Deployment](#deployment) · [Troubleshooting](#troubleshooting) · [Tests](#tests)

## Quick start

From the root of a checkout or extracted source archive, run the following commands.

```sh
node --version
node src/cli.mjs --headless
```

Leave the process running. In a second terminal, check the listener.

```sh
curl -fsS http://127.0.0.1:20570/healthz
```

A fresh configuration returns this response even before a provider is connected.

```json
{"name":"RelayDesk Proxy","status":"ok","relay":"online"}
```

1. Enter `http://127.0.0.1:20570/portal` in your browser's address bar. For a remote server, [open an SSH tunnel](#remote-access-over-ssh) first.
2. Choose **Manage provider keys**. Enter a name, the provider's API root such as `https://api.example.com/v1`, and its real API key. Leave off endpoint names such as `/responses`.
3. Choose **Test connection**. The relay sends an authenticated `GET /models` with a 10-second timeout and follows no redirects. If your provider lacks model listing, you can still save it and [test a request](#verify-a-live-request).
4. Choose **Save provider**. Under **Client credentials**, copy the base URL and the generated 48-character proxy key.
5. Configure [Codex directly](#direct-codex) or [use CC Switch](#with-cc-switch). Both use the same credentials.

**To shut down completely**, press Ctrl+C in the server terminal. **Stop relay** in the dashboard only pauses new API calls. Existing calls can finish, and the portal stays available.

### Signal desk

The portal shows deliveries, retry causes, active calls, time to first response, and a searchable activity table. The screenshot shows **Sample data**. Switch it off to see live counters before setup. Adding a provider automatically switches to live traffic. Preview data never enters the logs or metrics.

![RelayDesk Proxy dashboard showing sample retry counts, delivery times, and request outcomes](docs/signal-desk.png)

## Client setup

Each provider has a separate proxy key. The key a client sends selects the upstream for that request. Keep the real provider key on the server.

```text
Codex ──────────────────▶ RelayDesk Proxy ──▶ Provider
Codex ──▶ CC Switch ────▶ RelayDesk Proxy ──▶ Provider
```

| Setting | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:20570/v1` |
| API key | Generated proxy key from **Client credentials** |
| Model | Exact identifier supported by your provider |
| Transport | HTTP with JSON or server-sent events (SSE) |

The relay supports `/v1/responses`, `/v1/chat/completions`, and other HTTP routes under `/v1/`. The provider must support the endpoint your client uses. Model mapping, protocol translation, and WebSocket transport are outside the relay's scope.

### Direct Codex

Merge [deploy/codex.toml](deploy/codex.toml) into `~/.codex/config.toml`. Set `model_provider` once at the top level, before any TOML tables. Keep your existing model and reasoning settings. This example assigns retry handling to RelayDesk Proxy.

```toml
model_provider = "relaydesk"

[model_providers.relaydesk]
name = "RelayDesk Proxy"
base_url = "http://127.0.0.1:20570/v1"
env_key = "RELAYDESK_API_KEY"
wire_api = "responses"
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
```

In Bash or Zsh, read the **proxy key** without echoing it or saving it in shell history. Start Codex from the same shell.

```bash
printf 'RelayDesk Proxy key: '
read -r -s RELAYDESK_API_KEY
printf '\n'
export RELAYDESK_API_KEY
codex
```

For a persistent setup, supply `RELAYDESK_API_KEY` through your secret manager. This variable belongs to the client. The server reads providers from its own configuration file.

### With CC Switch

1. Add a custom provider in the Codex section of CC Switch and name it **RelayDesk Proxy**.
2. Enter the base URL and generated proxy key from **Client credentials**.
3. Choose the Responses HTTP format if prompted. Save and activate the provider, then restart Codex.
4. If CC Switch is running a local forwarding listener, keep Codex pointed at that listener. The CC Switch upstream should point to RelayDesk Proxy.

### Verify a live request

Send a message in Codex and find it in **Activity tape**. A row marked `×1` took one attempt. A row marked `×3` took three attempts, including two retries.

To check the Responses API independently, export the proxy key as shown above and replace `YOUR_MODEL_ID` with an available model. This sends a real request that your provider may bill.

```bash
printf 'Authorization: Bearer %s\n' "$RELAYDESK_API_KEY" |
  curl --no-buffer --show-error --silent --header @- \
    --header 'Content-Type: application/json' \
    --data '{"model":"YOUR_MODEL_ID","input":"Reply with OK.","stream":true}' \
    http://127.0.0.1:20570/v1/responses
```

For a local simulation without credentials or provider charges, use [the verification script](#tests).

## How retries work

1. **Authenticate and buffer.** The relay checks the bearer key, selects the provider, and buffers the original body. It replaces authorization, removes connection-specific and sensitive forwarding headers, and preserves the API path suffix and query string.
2. **Retry temporary failures.** HTTP 429 and 5xx responses, `gateway_queue_full`, `rate_limit_exceeded`, connection failures, timeouts, and early stream interruptions can trigger another attempt. Backoff grows exponentially with jitter. A longer `Retry-After` takes precedence. If the wait cannot fit the remaining budget, the relay returns an error.
3. **Guard the stream.** The relay holds setup events and partial SSE frames until it has a usable payload. While waiting, it can send SSE comments to keep the client connected. A heartbeat may commit HTTP 200, so subsequent errors can arrive as SSE events. Non-streaming requests receive no synthetic bytes.
4. **Stop replaying when delivery begins.** After forwarding answer content, the relay will never repeat that request. A later stream interruption produces a complete error event when the client is still connected. Interrupted binary transfers close the connection. Client disconnection cancels the active attempt or wait.

> **Retries can repeat work.** A provider may accept or bill a request before the connection fails. For operations with side effects, use provider-supported idempotency keys. The relay forwards keys supplied by the client.

The relay inspects small JSON responses up to 1 MiB. Larger responses stream with backpressure. The initial SSE buffer holds up to 2 MiB or 4,096 events. Individual SSE frames are limited to 16 MiB.

## Configuration

Run `node src/cli.mjs --help` to see the available options. Command-line flags override environment variables. Host and port then fall back to the configuration file and built-in defaults.

| Flag | Server environment variable | Default |
| --- | --- | --- |
| `--host` | `RELAYDESK_HOST` | `127.0.0.1` |
| `--port` | `RELAYDESK_PORT` | `20570` |
| `--config` | `RELAYDESK_CONFIG` | `$XDG_CONFIG_HOME/relaydesk-proxy/config.json`, falling back to `~/.config/relaydesk-proxy/config.json` |
| `--headless` | `RELAYDESK_HEADLESS=1` | Interactive terminals show activity unless headless mode is enabled. The startup banner always prints. |
| `--log-file` | `RELAYDESK_LOG_FILE` | File logging disabled |

For a custom configuration path and persistent activity history, start the server with these options.

```sh
node src/cli.mjs --headless \
  --config "$HOME/.config/relaydesk-proxy/config.json" \
  --log-file "$HOME/.local/state/relaydesk-proxy/activity.jsonl"
```

### Retry and concurrency limits

The first run creates the configuration file. **Reveal proxy config** shows its path and redacted settings. Stop the process before editing JSON manually and restart it to apply changes. Use one running instance per file.

| JSON field | Default | Behavior |
| --- | ---: | --- |
| `autostart` | `true` | Enable forwarding when the process starts. Configure boot startup separately. |
| `maxInflight` | `32` | Concurrent calls including uploads, waits, and streams. Additional calls receive 503 with `Retry-After: 1`. |
| `retry.maxWaitMs` | `1800000` | 30 minutes from completed upload to first answer. Zero disables the deadline. |
| `retry.maxRetries` | `0` | Unlimited additional attempts within the time budget. A positive value caps retries after the first attempt. |
| `retry.baseDelayMs` | `500` | Initial backoff ceiling in milliseconds. |
| `retry.maxDelayMs` | `30000` | Local backoff ceiling before applying `Retry-After`. |
| `retry.timeoutMs` | `120000` | Connection, header, and socket idle timeout. Also bounds stalled downstream writes. |
| `retry.heartbeatMs` | `12000` | Pre-answer SSE comment interval. Zero disables heartbeats. |
| `retry.maxBodyBytes` | `33554432` | 32 MiB per request. Larger uploads receive 413. |

For example, merge this fragment into the existing file to allow at most **four attempts** within **90 seconds**. Preserve the existing `providers` array and any other settings.

```json
{
  "retry": {
    "maxWaitMs": 90000,
    "maxRetries": 3
  }
}
```

Setting both limits to zero allows indefinite waits. When increasing concurrency or request size, budget memory for all simultaneous replay buffers, JSON parsing, and response buffers.

### Keys and access

- **Storage.** Provider keys and proxy keys are plaintext in the private configuration file. Config and optional log files use mode `0600`. Newly created directories use `0700`. Keep credentials, backups, and activity logs out of version control.
- **Rotation.** Each new provider receives 24 random bytes encoded as 48 lowercase hex characters, equivalent to `openssl rand -hex 24`. Editing preserves its proxy key. Changing the base URL requires re-entering the upstream key. Rotation or revocation affects new requests immediately. Update all clients that use that provider.
- **Local trust.** Management routes require loopback access and check the Host header, browser origin, and fetch metadata. Local processes can manage providers and reveal proxy keys. Use a dedicated host or isolated network namespace if other local users are untrusted.
- **Network exposure.** The listener serves plain HTTP. A non-loopback bind prints a warning. Prefer an SSH tunnel. If sharing the API over a network, use a firewall and TLS termination restricted to `/v1/*`. Never forward management routes through a proxy that makes remote callers appear local. Remote upstreams require HTTPS.

## Monitoring

All paths below use the same listener. The default origin is `http://127.0.0.1:20570`.

| Route | Access | Purpose |
| --- | --- | --- |
| `/v1/*` | Bearer proxy key | Forward a request to the corresponding provider |
| `/healthz` | Public | Check process liveness and forwarding state |
| `/portal` | Loopback | Open Signal desk and manage providers |
| `/metrics` | Loopback | Read counters, latency buckets, active calls, and recent activity as JSON |
| `/portal/events` | Loopback | Receive live snapshots over SSE |
| `/activity.log` | Loopback | Read up to 250 completed calls, newest first |
| `/activity.log?download` | Loopback | Download the same activity window as JSON Lines |

**Reading the counters**

- `delivered` counts completed 2xx calls, including non-chat endpoints. `direct` and `retried` split successful calls by attempt count.
- `dropped` includes failed calls, disconnections, interrupted streams, and capacity rejections. Authentication failures and requests rejected while forwarding is paused are excluded.
- `retries` counts scheduled waits. `inflight` includes all active calls. `waiting` counts the subset currently in backoff.
- `firstMs` measures time until the first forwarded response, excluding heartbeat comments. `durationMs` covers the entire call. Latency buckets group deliveries under 10 seconds, from 10 to under 20 seconds, and 20 seconds or more.

Counters and recent activity reset on process restart. To retain history, use `--log-file`. Logs include the model, path, provider ID, timing, retry reasons, and outcome. They omit request bodies, headers, and query strings. Avoid sensitive data in paths and model names. Rotate the file externally and restart the process to reopen it. If the disk writer falls 4 MiB behind, the relay warns and skips disk entries until it catches up.

## Deployment

### Remote access over SSH

Keep the server bound to `127.0.0.1`. Run this on the computer hosting the browser or Codex, replacing `user@server` with your SSH destination. Leave the tunnel running.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:20570:127.0.0.1:20570 user@server
```

The local portal and API URLs now reach the remote service. If local port 20570 is busy, change the first port in the tunnel and use that local port in the browser and client.

### systemd

Install Node.js 24+ on the system service PATH. The [service unit](deploy/relaydesk-proxy.service) uses a dynamic account and restricts home directory access, so it cannot use a Node installation available only through a user's shell profile.

Stop any foreground instance on the same port. From the checkout root, install the application and enable startup at boot.

```sh
sudo install -d -m 0755 /opt/relaydesk-proxy
sudo cp -R src web package.json /opt/relaydesk-proxy/
sudo install -m 0644 deploy/relaydesk-proxy.service /etc/systemd/system/relaydesk-proxy.service
sudo systemctl daemon-reload
sudo systemctl enable --now relaydesk-proxy
sudo systemctl status relaydesk-proxy
```

The service has its own config at `/var/lib/relaydesk-proxy/config.json` and log at `/var/log/relaydesk-proxy/activity.jsonl`. Configure providers through the service's portal. Inspect startup messages with `sudo journalctl -u relaydesk-proxy -f`. To stop the process, use `sudo systemctl stop relaydesk-proxy`.

### Docker on Linux

The [Dockerfile](Dockerfile) uses Node.js 24, runs as an unprivileged user, and includes a health check. Host networking preserves loopback access to the management routes. A named volume retains `/data/config.json` across container replacements.

```sh
docker build -t relaydesk-proxy:local .
docker run -d --name relaydesk-proxy --restart unless-stopped \
  --network host --read-only --cap-drop ALL --security-opt no-new-privileges \
  -v relaydesk-data:/data relaydesk-proxy:local
docker logs relaydesk-proxy
```

Keep the default bind address. Standard bridge port forwarding changes the peer address and can prevent portal access. Use `docker stop relaydesk-proxy` to stop the container and `docker start relaydesk-proxy` to resume.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `EADDRINUSE` at startup | Stop the existing process or pass `--port 20571` and change the client URL. **Stop relay** leaves the listener open. |
| Portal returns 403 | Enter the loopback URL directly in the address bar or use an SSH tunnel. Cross-site navigation and nonlocal management requests can be blocked. |
| Health is OK but requests fail | Check that forwarding is online, a provider is saved, and the key is active. Health does not contact the provider. |
| 401 with no activity row | Send the generated proxy key as `Authorization: Bearer <key>`. Check for rotation or revocation. |
| 401 on the activity tape | Check the saved upstream API key and its permissions. |
| Connection test returns 404 | Check the API root and whether the provider implements `GET /models`. Avoid duplicated `/v1` segments. |
| 503 or long waits | Check the gateway switch, `maxInflight`, and **Retry weather**. A local capacity rejection appears as `503 BUSY`. |
| Stream ends with `STREAM ERR` | Inspect the activity row. If content already arrived, the relay cannot safely replay it. Check idle timeouts and disable buffering on any intervening HTTP proxy. |

## Tests

Run these from the repository root with Node.js 24+ and npm. The tests use temporary loopback ports and require no real provider credentials or running relay.

```sh
npm test
npm run verify
```

The [verification script](scripts/verify.mjs) launches the CLI with a disposable config, registers a simulated provider, and sends one streaming request. It checks body equality across all attempts, upstream authorization, the final response, counters, and private log permissions. Expected output follows.

```text
RelayDesk Proxy verified 429 → 503 → early stream drop → 200 OK
4 identical requests, 3 retries, 1 delivered, 0 dropped, 0 inflight
```

If Codex CLI is installed, `npm run verify:codex` exercises the same failure sequence through the actual client using a temporary Codex home and the bundled TOML. The integration was tested with Codex CLI 0.154.0.

## Project layout

| Path | Contents |
| --- | --- |
| [src/cli.mjs](src/cli.mjs) and [src/config.mjs](src/config.mjs) | Startup, shutdown, configuration, and credential storage |
| [src/server.mjs](src/server.mjs) | HTTP routing, portal access, and provider management |
| [src/relay.mjs](src/relay.mjs) and [src/stream.mjs](src/stream.mjs) | Request replay, retry decisions, and SSE framing |
| [src/telemetry.mjs](src/telemetry.mjs) | Metrics, activity history, and live updates |
| [web/](web/) | Offline dashboard and bundled assets |
| [deploy/](deploy/) | Codex configuration and systemd unit |
| [test/](test/) and [scripts/](scripts/) | Automated tests and end-to-end verification |

### Third-party assets

The bundled Latin subsets of [DM Sans](web/fonts/dm-sans-LICENSE.txt), [Newsreader](web/fonts/newsreader-LICENSE.txt), and [Geist Mono](web/fonts/geist-mono-LICENSE.txt) come from Fontsource 5.3.1 under the SIL Open Font License. Selected Tabler icons 3.60.0 use the [MIT license](web/tabler-LICENSE.txt).
