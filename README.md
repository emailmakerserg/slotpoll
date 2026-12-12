# SlotPoll

Self-hosted, zero-dependency group meeting and date polling service with a live Server-Sent Events (SSE) web UI.

![SlotPoll dashboard](docs/screenshot.png)

## Features

- **Group Meeting Polls** — Create polls with multiple proposed time slots, configurable participant quorum, deadlines, and invitee lists.
- **Weighted Slot Ranking** — Participants vote `yes` (2 pts), `if_need_be` (1 pt), or `no` (0 pts) per slot; ties break by `yes` count, then slot order.
- **Declarative Poll Lifecycle** — Explicit finite state machine (`open` → `quorum_reached` → `finalized` / `cancelled`, plus `expired` with deadline extension back to `open`).
- **Optimistic Concurrency Control** — Version-checked mutations prevent stale updates when multiple participants act concurrently.
- **Automatic Deadline Watchdog** — Background periodic watchdog transitions overdue polls to `expired` without external schedulers.
- **Reliable Notification Pipeline** — Stateless attention filter deduplicates invites within a merge window and enforces daily reminder budgets; failed deliveries fall back to a persistent retryable outbox queue.
- **Live Web UI** — Zero-build HTML/JS dashboard streamed over SSE with automatic revision gap recovery and unsaved form protection.
- **Pluggable Persistence** — In-memory transactional store out of the box, with a drop-in PostgreSQL adapter (`DATABASE_URL`).

## Quick Start

Requires **Node.js 20+**. No `npm install` needed for the default in-memory mode.

```bash
npm start
# SlotPoll listening on http://127.0.0.1:4400
```

Open [http://127.0.0.1:4400](http://127.0.0.1:4400) in your browser.

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `4400` | HTTP listen port |
| `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` for container/LAN access) |
| `DATABASE_URL` | *(empty)* | Optional PostgreSQL connection string (uses in-memory store when unset) |
| `OPERATOR_TOKEN` | *(empty)* | Optional Bearer token required for API calls when set |
| `SEED` | `Date.now()` | Optional numeric PRNG seed for deterministic runs |

## Demo Data

With the server running, populate realistic sample meeting polls (`Q3 Architecture Review`, `Team Offsite Dates`, `Frontend Guild Sync`) and participant votes:

```bash
npm run demo
```

To target a different host or port:

```bash
SLOTPOLL_URL=http://127.0.0.1:4400 npm run demo
```

## HTTP API Overview

All commands and queries return a uniform JSON envelope (`{ ok: true, receipt }` or `{ ok: false, code, detail }`).

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/healthz` | Health check (`{ ok: true }`) |
| `GET` | `/api/doors` | Machine-readable catalog of all actions and input schemas |
| `GET` | `/api/mirror-polls` | Current snapshot of the polls state tree |
| `GET` | `/api/mirror-polls/live` | Live SSE stream of state updates |
| `POST` | `/api/polls/create` | Create a new meeting poll (`title`, `options`, `quorum`, `deadlineMs`, `invitees`, `organizerId`) |
| `POST` | `/api/polls/vote` | Submit or update a vote (`id`, `version`, `participantId`, `optionId`, `choice`) |
| `POST` | `/api/polls/finalize` | Finalize a poll with the winning or chosen slot (`id`, `version`, `selectedOptionId`, `organizerId`) |
| `POST` | `/api/polls/extendDeadline` | Reopen an expired poll with a future deadline (`id`, `version`, `deadlineMs`) |
| `POST` | `/api/polls/cancel` | Cancel an active poll (`id`, `version`, `reason`) |
| `POST` | `/api/polls/retryNotification` | Retry a queued notification from the outbox (`queueId`) |
| `GET` | `/api/polls/inspect?id=P-1` | Inspect a poll, its ranked slot tally, and outbox status |

## Architecture

SlotPoll separates domain logic, runtime infrastructure, transport, and I/O adapters with strict dependency boundaries verified by automated tests:

- **`polls/`** — Domain layer: `Poll` entity and declarative transition table (`poll.js`), pure slot scoring and quorum evaluation (`quorum.js`), domain status vocabulary (`vocabulary.js`), and the `Polls` service controller (`index.js`).
- **`components/`** — Reusable infrastructure modules: retryable outbox queue (`C10_retryable_outbox_queue.js`), periodic watchdog loop (`C11a_periodic_watchdog_loop.js`), and outbound notification deduplication/rate-limiting filter (`C17_outbound_attention_filter.js`).
- **`frame/`** — Domain-agnostic runtime primitives: `ActionSpec` validation and HTTP route generation, state machine transition engine (`arcs.js`), hierarchical state tree (`process-tree.js`), live UI read-model projections (`ui-mirroring.js`), event bridges (`bridge.js`), cooperative cancellation signals (`signal.js`), and resource pools (`waiting.js`).
- **`transport/`** — Minimal Node.js `http` and SSE server (`web-server.js`) with request size limits and static file serving.
- **`world/`** — External I/O adapters: live clock & seeded PRNG (`real.js`), scrypt/Bearer auth helpers (`auth.js`), in-memory transactional store (`store-memory.js`), and PostgreSQL store (`store-pg.js`).
- **`public/`** — Zero-build browser UI (`index.html`, `mirror.js`, `skins.js`) that renders forms directly from `/api/doors` and syncs state over SSE.
- **`assembly.js` & `main.js`** — Composition root and environment bootstrap with graceful `SIGINT`/`SIGTERM` shutdown.

## Tech Stack

- **Runtime**: Node.js 20+ (CommonJS, native `node:http`, `node:crypto`, `node:test`)
- **Dependencies**: Zero runtime dependencies for in-memory mode; optional `pg` driver when using PostgreSQL
- **Frontend**: Vanilla HTML5, CSS3, ES2022, and native `EventSource` (SSE) — no bundler or build step
- **Storage**: In-memory transactional store (default) or PostgreSQL 14+ (`JSONB` snapshots)

## Deployment & Resource Requirements

SlotPoll is lightweight enough to run on minimal VPS instances, single-board computers, or small containers:

| Resource | Minimum | Recommended (Production) |
| --- | --- | --- |
| **CPU** | 1 vCPU (shared) | 1–2 vCPU |
| **RAM** | 64 MB | 128–256 MB |
| **Disk** | 20 MB (source only) | 500 MB+ (logs & OS) |
| **Database** | None (in-memory) | Optional PostgreSQL 14+ (install `pg` package and set `DATABASE_URL`) |

For production deployments behind a reverse proxy (Nginx, Caddy, or Traefik), ensure proxy buffering is disabled for `/api/*/live` endpoints so Server-Sent Events stream in real time.

## Tests

Run the full test suite (state machine coverage, module boundary isolation, action contract checks, SSE revision sync, persistence contracts, and end-to-end poll workflows):

```bash
npm test
```

To also run the live PostgreSQL persistence contract test:

```bash
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/slotpoll npm test
```

## License

AGPL-3.0-only — see [LICENSE](LICENSE).
