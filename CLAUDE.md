# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

A Docker-based worker bot that periodically calls paid HTTP APIs via the Tempo CLI (`tempo request -t ...`), which settles each call in USDC on the Tempo payment blockchain. There is no build step, no test suite, no lint config — everything is plain Node ESM running inside Ubuntu containers.

User-facing docs (setup, task schema, philosophy) live in [README.md](README.md) and are in Vietnamese. Don't duplicate them here.

## Common commands

```bash
# Build image and bring workers up
docker compose build
docker compose up -d              # all workers
docker compose up -d worker-01    # one worker
docker compose logs -f worker-01
docker compose down

# Wallet — must run inside the worker's container so it hits the right volume
docker compose run --rm -it worker-01 tempo wallet login
docker compose run --rm worker-01 tempo wallet -t whoami
docker compose run --rm worker-01 tempo wallet -t balance

# Inspect runtime state from the host
node scripts/check-log.mjs all
node scripts/check-log.mjs worker-01
node scripts/relogin.mjs worker-01   # wraps the docker compose run login flow

# Syntax-check (no test runner is set up)
node --check scripts/scheduler.mjs
```

The `package.json` scripts (`npm start`, `npm run log`, …) exist but are mostly thin wrappers. Inside the container the entrypoint is always `node scripts/scheduler.mjs` with `WORKER_ID` set via env.

## Architecture

### Per-worker isolation is the central invariant

Every worker has **three independent slots** that must all line up by id:

1. An entry in [config/workers.json](config/workers.json) (`id`, `tasksFile`, runtime dirs, `balance` thresholds).
2. A service in [docker-compose.yml](docker-compose.yml) with `WORKER_ID=worker-XX` and its own named volume `tempo-wallet-XX:/root/.tempo`.
3. Entries in `WORKER_PROFILES` and `WORKER_SCHEDULE` constants near the top of [scripts/scheduler.mjs](scripts/scheduler.mjs).

If a worker is missing from any one of these, it will either fail to start, share a wallet with another worker, or fall back to default cadence. Adding a new worker is therefore a 4-file change (also create `scripts/tasks-worker-XX.json`). The checklist in [README.md](README.md) is the source of truth — keep it in sync if you change the wiring.

### Scheduler control flow

[scripts/scheduler.mjs](scripts/scheduler.mjs) is one process per container:

1. Reads `WORKER_ID` env → loads its row from `config/workers.json` → loads `tasksFile`.
2. Calls `tempo wallet -t balance`, parses the USDC amount out of stdout with a regex (`parseUsdcBalance`).
3. Infinite loop:
   - `isWithinSchedule` checks `WORKER_SCHEDULE[WORKER_ID]` in **UTC+7** (hardcoded `TZ_OFFSET_HOURS = 7`). Night shift is encoded as `start > end`.
   - Every `balance.checkEveryNTasks` iterations, re-check balance. Below `stopThresholdUsdc` → write an alert and sleep 30 min. Below `lowThresholdUsdc` → alert but keep going.
   - Pick a random task, run `applyRandomize` (each key in `randomize` overwrites the same key in `payload` with a random choice), then `callTempo`.
   - `callTempo` shells out to `tempo request -t -X <METHOD> [...] <url>`. POST sends `-d <json>`; GET serialises payload into a querystring.
   - Optional: if the task has `pollJob: true` and the response contains `jobId`, `pollJob` polls `/jobs/<id>` until `status` is `done` or `failed`.
   - Sleep a uniform random number of minutes in `[minInterval, maxInterval]` from `WORKER_PROFILES`.

### Runtime file layout (written by scheduler, read by check-log)

For each task execution, three files are produced under `runtime/<worker>/`:

- `payloads/<task-id>_<ts>.json` — the actual payload sent (post-randomize).
- `results/<task-id>_<ts>.json` — `{ ok, code, task, payloadFile, stderr?, output }`.
- `logs/payment.log` — single appended line `<iso-ts> <task-id> code=<n> OK|ERR`.

Plus `state/current.json` (overwritten each step: `starting | idle-off-hours | checking | running | sleeping`) and `alerts/<kind>_<ts>.json` (balance-low, balance-critical, loop-error).

[scripts/check-log.mjs](scripts/check-log.mjs) reads these files directly from the host — it does **not** talk to the running container.

### Image and CLI install

[Dockerfile](Dockerfile) installs Node 22 on Ubuntu 24.04 and then `curl -fsSL https://tempo.xyz/install | bash`, symlinking `tempo` into `/usr/local/bin`. The wallet lives at `/root/.tempo` and is the **only** path that needs to be a named volume per worker — everything else is bind-mounted from the project root.

### Task URLs are placeholders

Every `url` in `scripts/tasks-worker-*.json` currently points at `https://your-tempo-proxy.example.com/...`. These are illustrative and must be replaced with real Tempo payment proxy endpoints before the bot does anything useful. Don't treat them as real services when reasoning about behaviour.

## Conventions worth respecting

- The codebase is intentionally tiny and dependency-free (no `node_modules`, just stdlib). Don't introduce a package unless the task requires it.
- All shelling out goes through the local `runCmd` helper in `scheduler.mjs` — it captures stdout/stderr and enforces a timeout. Reuse it rather than calling `spawn` directly.
- Comments and user-facing strings in tasks/README are Vietnamese; code identifiers and log prefixes are English. Match the surrounding style when editing.
