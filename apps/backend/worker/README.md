# @scani/worker (apps/backend/worker)

BullMQ consumer. Runs every scheduled (cron) and user-initiated async job. The api enqueues; this binary processes. There is no separate cron app — repeatable schedules are registered with BullMQ at boot via `upsertJobScheduler` from descriptors in `@scani/jobs`.

## Layout

```
src/
├── index.ts                boot orchestrator (Sentry → env → container → providers → register processors → register schedules → start worker → SIGTERM)
├── config/
│   ├── env.ts              zod schema for worker-owned env (REDIS_URL, DATABASE_URL, AI_DEFAULT_PROVIDER, …)
│   └── container.ts        typedi bootstrap — imports @scani/domain barrels for side-effect @Service() registration
└── processors/             one file per BullMQ job (extends UserJobProcessor or ScheduledJobProcessor)
    ├── active-pricing.ts               (scheduled, every 15 min: crypto open apps show)
    ├── app-open-refresh.ts             (user-initiated, on app open — finds the accounts to refresh, SC-1671)
    ├── apy-payouts.ts                  (scheduled, daily 00:00 UTC)
    ├── backfill-counterparty.ts        (scheduled, nightly 05:30 UTC)
    ├── backfill-token-identity.ts      (scheduled, weekly Sun 02:00 UTC)
    ├── budget-app-import.ts            (user-initiated; import and undo)
    ├── categorize-transactions.ts      (scheduled, hourly — categories by transaction type, then opt-in AI suggestions)
    ├── currency-rate-refresh.ts        (user-initiated)
    ├── db-backup.ts                     (scheduled, daily 06:00 UTC — pg_dump to the archive bucket)
    ├── demo-reset.ts                   (scheduled, daily 06:00 UTC — ARMED ONLY when SCANI_DEMO_MODE=1, and then it is the only schedule this worker registers)
    ├── dlq-depth-probe.ts              (scheduled, every 15 minutes)
    ├── document-parse.ts               (user-initiated)
    ├── engine-shadow.ts                (scheduled, nightly 05:45 UTC)
    ├── exchange-balances.ts            (scheduled, hourly)
    ├── exchange-import.ts              (user-initiated)
    ├── exchange-transactions.ts        (scheduled, daily 01:00 UTC)
    ├── file-import.ts                  (user-initiated)
    ├── hide-closed-holdings.ts         (scheduled, nightly 04:30 UTC)
    ├── historical-price-backfill.ts    (scheduled, nightly 03:00 UTC)
    ├── holding-price-update.ts         (user-initiated)
    ├── ingest-transactions.ts          (user-initiated; chains follow-up jobs)
    ├── job-heartbeat-probe.ts          (scheduled, every 15 minutes)
    ├── manual-holdings-create.ts       (user-initiated)
    ├── payment-due-reminder.ts         (scheduled, hourly — selects users at local 17:00)
    ├── payment-horizon-roll.ts         (scheduled, nightly 04:45 UTC)
    ├── portfolio-history-backfill.ts   (user-initiated)
    ├── portfolio-value-rollup.ts       (scheduled, nightly 04:00 UTC)
    ├── pricing.ts                      (scheduled, hourly)
    ├── reconcile-orphaned-user-jobs.ts (scheduled, every 15 minutes — sweep stuck rows)
    ├── reconcile-pending-credentials.ts (scheduled, every 15 minutes)
    ├── holding-cache-due.ts            (scheduled, every 15 minutes)
    ├── refresh-account-balance.ts      (user-initiated)
    ├── rescore-scam-tokens.ts          (scheduled, nightly 02:30 UTC)
    ├── screenshot-parse.ts             (user-initiated)
    ├── alert-sweep.ts                 (scheduled, daily 09:00 UTC)
    ├── activation-nudge.ts            (scheduled, daily 10:00 UTC, off by default)
    ├── split-holding-probe.ts          (scheduled, nightly 04:30 UTC)
    ├── stale-sync-probe.ts             (scheduled, hourly)
    ├── transfer-linking.ts             (scheduled, nightly 03:45 UTC)
    ├── user-backup.ts                  (user-initiated)
    ├── user-backup-restore.ts          (user-initiated)
    ├── user-data-delete.ts             (user-initiated)
    ├── wallet-balances.ts              (scheduled, hourly)
    ├── wallet-import.ts                (user-initiated)
    ├── wallet-import-confirm.ts        (user-initiated)
    └── weekly-digest.ts                (scheduled, Monday 08:00 UTC)
```

## Boot flow (load-bearing)

`src/index.ts` runs in this exact order:

1. `import 'reflect-metadata'`.
2. Sentry init.
3. `loadEnv()` — fail-fast on required env.
4. `initializeContainer()` — registers `@Service()` classes from `@scani/domain`.
5. `buildProviderRegistry()` — provider registry (cloud or direct mode).
6. **Resolve every processor class** via `Container.get(...)` — side-effect imports at the top of `index.ts` ensure typedi has them registered. The list lives in `index.ts` itself; adding a new processor means importing it here AND calling `workerClient.register()`.
7. Register the BullMQ Worker on the shared `scani-jobs` queue + the dead-letter `scani-dlq`.
8. Register repeatable schedules from `SCHEDULED_JOB_DESCRIPTORS` in `@scani/jobs` via `JobScheduler.upsertAll()`, which reconciles: a schedule dropped from that list is removed from BullMQ rather than firing forever. Under `SCANI_DEMO_MODE=1` the worker registers `DEMO_RESET_SCHEDULE` and nothing else.
9. SIGTERM/SIGINT: drain in-flight jobs, `Sentry.flush(2s)`, exit.

## Processor anatomy

Every processor extends one of two base classes from `@scani/queue`:

- **`UserJobProcessor<TPayload, TResult>`** — for jobs the api enqueues per-user. The base class handles zod-parse of payload, lifecycle pub/sub (`active` → `completed` / `failed`), error wrapping (preserving `UnrecoverableError instanceof` so BullMQ skips retries on user-actionable failures), and 32KB result-payload truncation.
- **`ScheduledJobProcessor`** — for cron jobs. The base class auto-wraps the body in `JobLock` (Postgres advisory lock keyed by `descriptor.lockName`) so two overlapping fires of the same schedule silently no-op rather than racing.

Inside a processor's `process()` body, do exactly three things:
1. Resolve the use case from typedi (`Container.get(SyncWalletBalancesUseCase)`).
2. Call `useCase.execute(payload)`.
3. Optionally enqueue a follow-up job via `Container.get(BullMqEnqueueService)` and emit a realtime entity-change event.

Domain logic does NOT live in processors. If you find yourself writing `if`-branches over domain state inside a processor, that logic belongs in a `@scani/domain` use case.

## Lock patterns

- **`JobLock`** (advisory Postgres lock) — used implicitly by `ScheduledJobProcessor` when the descriptor sets `lockName`. Prevents overlapping fires of the same cron job.
- **`RedisResourceLock`** (Redis SET-NX) — used explicitly inside `holding-price-update.ts` to debounce double-clicks on the per-holding "update price" button. Returns `{ ok: false, reason: 'lock-contention' }` rather than throwing, so the user-facing job result is honest about why nothing happened.

## Adding a new async job

1. Add a job descriptor (id, payload schema, retry policy, jobId-strategy, summarizer) in `packages/business/jobs/src/`.
2. Add the processor class here under `src/processors/`.
3. Side-effect-import the class at the top of `src/index.ts`.
4. Call `workerClient.register(Container.get(YourProcessor))` in the registration loop.
5. For scheduled jobs only: also add the descriptor to `SCHEDULED_JOB_DESCRIPTORS` in `packages/business/jobs/src/scheduled-jobs/index.ts`.

## Local dev

```bash
# full stack
bun run dev:stack

# OR host-side: infra in Docker, worker in process
docker compose up -d postgres redis
bun dev:worker
```

## Deploy

Compiled to a single binary via `bun build --compile`. Runtime image is `debian:bookworm-slim` + `/app/server`. No HTTP port, no healthcheck — Fly observes the machine's exit status; BullMQ liveness is the signal that the worker is healthy. Deploys to Fly as `scani-worker` from `fly.toml`.

A deploy hands in-flight jobs back to the queue within `kill_timeout` (SC-1454). A hard death (OOM, host loss) cannot, and costs up to ~20 min before the stalled check reclaims the job: two passes of its 600s interval.

## Tests

Most testable logic lives in `@scani/domain/use-cases` (already covered in `packages/business/domain/tests/`). Worker-local tests cover only logic that's unique to this app:

- `processors/exchange-import.test.ts` — `isUnrecoverableExchangeError` classification (which upstream errors should bypass BullMQ retry policy).

Run:

```bash
bun test apps/backend/worker --timeout 30000
```
