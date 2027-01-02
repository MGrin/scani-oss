import {
  personalProviderFactories,
  platformProviderFactories,
} from '@scani/cloud-client/providers';
import 'reflect-metadata';
// CRITICAL: Validate env before importing modules that read process.env.
import { loadEnv } from './config/env';

const env = loadEnv();

import { loadCloudClientConfig } from '@scani/cloud-client';
import { DataProviderHealthMonitor } from '@scani/cloud-client/health-monitor';
import { probeDataProvider } from '@scani/cloud-client/health-probe';
import { servedVersion } from '@scani/config';
// Import DI-registered modules so Container.get() resolves the @scani/domain
// services + repositories the processors inject.
import '@scani/domain/repositories';
import '@scani/domain/services';
// Import @scani/jobs so its @Service-decorated mirrors + lock register against
// the framework's tokens BEFORE WorkerClient.start resolves them.
import '@scani/jobs';
import { awaitSchemaReady, db } from '@scani/db';
import { ensureDemoDatasetSeeded, isDemoModeRequested } from '@scani/domain/demo';
import { precomputeHomeReturns } from '@scani/domain/services';
import { DEMO_RESET_SCHEDULE, SCHEDULED_JOB_DESCRIPTORS } from '@scani/jobs';
import { createComponentLogger } from '@scani/logging';
import { flushSentry, initSentry, captureException as sentryCapture } from '@scani/logging/sentry';
import { buildProviderRegistry } from '@scani/providers/core/boot';
import { aiOpenAIFactory } from '@scani/providers/providers/ai-openai';
import { aiStubFactory } from '@scani/providers/providers/ai-stub';
import { airwallexFactory } from '@scani/providers/providers/airwallex';
import { binanceFactory } from '@scani/providers/providers/binance';
import { bitcoinFactory } from '@scani/providers/providers/bitcoin';
import { bitgetFactory } from '@scani/providers/providers/bitget';
import { bitstampFactory } from '@scani/providers/providers/bitstamp';
import { bunqFactory } from '@scani/providers/providers/bunq';
import { bybitFactory } from '@scani/providers/providers/bybit';
import { chainStubFactory } from '@scani/providers/providers/chain-stub';
import { coinbaseFactory } from '@scani/providers/providers/coinbase';
import { coingeckoFactory } from '@scani/providers/providers/coingecko';
import { defillamaFactory } from '@scani/providers/providers/defillama';
import { etherscanFactory } from '@scani/providers/providers/etherscan';
import { finnhubFactory } from '@scani/providers/providers/finnhub';
import { fioFactory } from '@scani/providers/providers/fio';
import { frankfurterFactory } from '@scani/providers/providers/frankfurter';
import { gateFactory } from '@scani/providers/providers/gate';
import { geminiFactory } from '@scani/providers/providers/gemini';
import { huobiFactory } from '@scani/providers/providers/huobi';
import { ibkrFactory } from '@scani/providers/providers/ibkr';
import { investecFactory } from '@scani/providers/providers/investec';
import { krakenFactory } from '@scani/providers/providers/kraken';
import { kucoinFactory } from '@scani/providers/providers/kucoin';
import { litecoinFactory } from '@scani/providers/providers/litecoin';
import { mexcFactory } from '@scani/providers/providers/mexc';
import { okxFactory } from '@scani/providers/providers/okx';
import { solanaFactory } from '@scani/providers/providers/solana';
import { tonFactory } from '@scani/providers/providers/ton';
import { tronFactory } from '@scani/providers/providers/tron';
import { wiseFactory } from '@scani/providers/providers/wise';
import { yahooFinanceFactory } from '@scani/providers/providers/yahoo-finance';
import { googleSheetsFactory } from '@scani/providers-google-sheets';
import {
  assertQueueBindings,
  FAILURE_EXPLAINER,
  JobScheduler,
  LIFECYCLE_MIRROR,
  PostgresResourceLock,
  QueueClient,
  RedisLifecyclePublisher,
  type ScheduledJobGroupDescriptor,
  ScheduledJobGroupProcessor,
  ScheduledJobProcessor,
  serveWorkerWake,
  WorkerClient,
} from '@scani/queue';
import {
  observeRedisReachability,
  type StrandReport,
  setSharedRedis,
  startRedisStrandWatchdog,
  strandedRedisError,
} from '@scani/rate-limiter';
import { scrubSentryBreadcrumb, scrubSentryEvent } from '@scani/shared';

const transientReport = new PostgresTransientReport();
initSentry({
  component: 'worker',
  release: env.SENTRY_RELEASE,
  scrubEvent: scrubSentryEvent,
  scrubBreadcrumb: scrubSentryBreadcrumb,
  adjustEvent: (event) => transientReport.adjust(event),
});

// Probe the data-provider at boot. The previous version exited on
// failure; the 2026-05-09 outage taught us that a transient
// dependency unreachability turns into a hard-down when the worker
// crashes on a rolling deploy of data-provider. We now warn + log +
// Sentry, leaving boot to proceed; user/cron jobs that need cloud
// providers will surface their own retries via BullMQ if data-provider
// is still down at processing time. A background re-probe (registered
// further down) tracks recovery.
// The result seeds the background monitor rather than alerting here. A
// worker that boots while the data-provider is mid-deploy is the same
// transient the monitor exists to ride out, so it goes through the same
// consecutive-failure threshold instead of paging immediately.
const dataProviderReachable = await (async () => {
  const probe = await probeDataProvider();
  if (probe.ok) return true;
  console.warn(
    `⚠️  Data-provider unreachable at ${probe.url} after ${probe.attempts} attempt(s): ${probe.error ?? `HTTP ${probe.status}`}`
  );
  return false;
})();

import { RedisRealtimeUpdatesService } from '@scani/realtime';
import { Redis } from 'ioredis';
import { Container } from 'typedi';
// Side-effect imports so each processor's @Service decorator runs and
// the class registers with the typedi Container before WorkerClient
// pulls them out and registers them.
import { ProviderFailureExplainer } from './lib/failure-explainer';
import { hasMemoryForReturns } from './lib/memory-budget';
import { isPostgresTransientError, PostgresTransientReport } from './lib/postgres-transient-error';
import { PrecomputingLifecycleMirror, ReturnsPrecomputeScheduler } from './lib/returns-precompute';
import { startOutboxDispatchLoop } from './outbox/outbox-dispatch-loop';
import { ActivationNudgeProcessor } from './processors/activation-nudge';
import { ActivePricingProcessor } from './processors/active-pricing';
import { AlertSweepProcessor } from './processors/alert-sweep';
import { AppOpenRefreshProcessor } from './processors/app-open-refresh';
import { ApyPayoutsProcessor } from './processors/apy-payouts';
import { BackfillCounterpartyProcessor } from './processors/backfill-counterparty';
import { BackfillTokenIdentityProcessor } from './processors/backfill-token-identity';
import {
  BudgetAppImportProcessor,
  BudgetAppImportUndoProcessor,
} from './processors/budget-app-import';
import { CategorizeTransactionsProcessor } from './processors/categorize-transactions';
import { CurrencyRateRefreshProcessor } from './processors/currency-rate-refresh';
import { DbBackupProcessor } from './processors/db-backup';
import { DemoResetProcessor } from './processors/demo-reset';
import { DlqDepthProbeProcessor } from './processors/dlq-depth-probe';
import { DocumentParseProcessor } from './processors/document-parse';
import { EngineShadowProcessor } from './processors/engine-shadow';
import { ExchangeBalancesProcessor } from './processors/exchange-balances';
import { ExchangeImportProcessor } from './processors/exchange-import';
import { ExchangeTransactionsProcessor } from './processors/exchange-transactions';
import { FileImportProcessor } from './processors/file-import';
import { HideClosedHoldingsProcessor } from './processors/hide-closed-holdings';
import { HistoricalPriceBackfillProcessor } from './processors/historical-price-backfill';
import { HoldingCacheDueProcessor } from './processors/holding-cache-due';
import { HoldingPriceUpdateProcessor } from './processors/holding-price-update';
import { IngestTransactionsProcessor } from './processors/ingest-transactions';
import { JobHeartbeatProbeProcessor } from './processors/job-heartbeat-probe';
import { ManualHoldingsCreateProcessor } from './processors/manual-holdings-create';
import { PaymentDueReminderProcessor } from './processors/payment-due-reminder';
import { PaymentHorizonRollProcessor } from './processors/payment-horizon-roll';
import { PortfolioHistoryBackfillProcessor } from './processors/portfolio-history-backfill';
import { PortfolioValueRollupProcessor } from './processors/portfolio-value-rollup';
import { PricingProcessor } from './processors/pricing';
import { ReconcileOrphanedUserJobsProcessor } from './processors/reconcile-orphaned-user-jobs';
import { ReconcilePendingCredentialsProcessor } from './processors/reconcile-pending-credentials';
import { RefreshAccountBalanceProcessor } from './processors/refresh-account-balance';
import { RescoreScamTokensProcessor } from './processors/rescore-scam-tokens';
import { ScreenshotParseProcessor } from './processors/screenshot-parse';
import { SplitHoldingProbeProcessor } from './processors/split-holding-probe';
import { StaleSyncProbeProcessor } from './processors/stale-sync-probe';
import { TransferLinkingProcessor } from './processors/transfer-linking';
import { UserBackupProcessor } from './processors/user-backup';
import { UserBackupRestoreProcessor } from './processors/user-backup-restore';
import { UserDataDeleteProcessor } from './processors/user-data-delete';
import { WalletBalancesProcessor } from './processors/wallet-balances';
import { WalletImportProcessor } from './processors/wallet-import';
import { WalletImportConfirmProcessor } from './processors/wallet-import-confirm';
import { WeeklyDigestProcessor } from './processors/weekly-digest';

const logger = createComponentLogger('worker');

// Single declarative list of processor instances. Adding a new async
// job is one new descriptor in @scani/jobs + one new processor class +
// one entry here. Container.get is called eagerly so any DI failure
// surfaces at boot rather than first-job-arrives.
function resolveProcessors() {
  return [
    // Scheduled / cron-triggered (no payload, lock via descriptor.lockName).
    Container.get(PricingProcessor),
    Container.get(ActivePricingProcessor),
    Container.get(WalletBalancesProcessor),
    Container.get(ExchangeBalancesProcessor),
    Container.get(ExchangeTransactionsProcessor),
    Container.get(ApyPayoutsProcessor),
    Container.get(HistoricalPriceBackfillProcessor),
    Container.get(PortfolioValueRollupProcessor),
    Container.get(TransferLinkingProcessor),
    Container.get(BackfillTokenIdentityProcessor),
    Container.get(BackfillCounterpartyProcessor),
    Container.get(HideClosedHoldingsProcessor),
    Container.get(ReconcilePendingCredentialsProcessor),
    Container.get(HoldingCacheDueProcessor),
    Container.get(ReconcileOrphanedUserJobsProcessor),
    Container.get(DlqDepthProbeProcessor),
    Container.get(DbBackupProcessor),
    Container.get(JobHeartbeatProbeProcessor),
    Container.get(StaleSyncProbeProcessor),
    Container.get(CategorizeTransactionsProcessor),
    Container.get(SplitHoldingProbeProcessor),
    Container.get(EngineShadowProcessor),
    Container.get(RescoreScamTokensProcessor),
    Container.get(PaymentDueReminderProcessor),
    Container.get(PaymentHorizonRollProcessor),
    Container.get(WeeklyDigestProcessor),
    Container.get(AlertSweepProcessor),
    // Shipped OFF; armed by ACTIVATION_NUDGE_ENABLED=1 (SC-1503).
    Container.get(ActivationNudgeProcessor),
    // Armed only when SCANI_DEMO_MODE=1; registered unconditionally so a demo
    // instance never boots with the schedule and no processor behind it.
    Container.get(DemoResetProcessor),
    // User-initiated (payload via UserJobDescriptor schema).
    Container.get(ScreenshotParseProcessor),
    Container.get(DocumentParseProcessor),
    Container.get(ExchangeImportProcessor),
    Container.get(WalletImportProcessor),
    Container.get(WalletImportConfirmProcessor),
    Container.get(FileImportProcessor),
    Container.get(ManualHoldingsCreateProcessor),
    Container.get(PortfolioHistoryBackfillProcessor),
    Container.get(HoldingPriceUpdateProcessor),
    Container.get(RefreshAccountBalanceProcessor),
    Container.get(AppOpenRefreshProcessor),
    Container.get(UserDataDeleteProcessor),
    Container.get(UserBackupProcessor),
    Container.get(UserBackupRestoreProcessor),
    Container.get(BudgetAppImportProcessor),
    Container.get(BudgetAppImportUndoProcessor),
    Container.get(IngestTransactionsProcessor),
    Container.get(CurrencyRateRefreshProcessor),
  ];
}

// One processor per grouped schedule (SC-1688), built over the step
// processors above, which stay registered by their own names so the admin's
// "Run now" still runs a single job. A step never throws out of its group, so
// the terminal-failure hook below never sees it; this reports it instead,
// under the step's own name.
function resolveGroups(processors: readonly unknown[]): ScheduledJobGroupProcessor[] {
  const steps = processors.filter(
    (p): p is ScheduledJobProcessor => p instanceof ScheduledJobProcessor
  );
  return SCHEDULED_JOB_DESCRIPTORS.filter(
    (d): d is ScheduledJobGroupDescriptor => 'steps' in d
  ).map(
    (d) =>
      new ScheduledJobGroupProcessor(d, steps, {
        onStepFailure: (step, err, job) =>
          sentryCapture(err, { jobName: step, jobId: String(job.id ?? 'unknown') }),
      })
  );
}

async function main(): Promise<void> {
  logger.info(
    {
      nodeEnv: env.NODE_ENV,
      scaniCloudUrl: loadCloudClientConfig().SCANI_CLOUD_URL ?? '(local fallback)',
    },
    '🚀 Starting Scani worker'
  );

  // Stand up the @scani/providers registry — single source of truth for
  // pricing/balance/tx/identity/AI dispatch.
  {
    const providerRedis = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });
    const built = await buildProviderRegistry({
      redis: providerRedis,
      env: process.env,
      providers: [
        ...platformProviderFactories([
          // Pricing — public APIs.
          defillamaFactory,
          frankfurterFactory,
          coingeckoFactory,
          finnhubFactory,
          // Yahoo runs *after* Finnhub by registration order so US-listed
          // equities still go to Finnhub first; Yahoo fills the gap for
          // non-US listings (.TO/.NE/.L/.DE/…). For fiat it is the fallback
          // for history only, where Frankfurter did not answer or neither
          // central bank it reads publishes: the hourly run sends fiat to
          // Frankfurter alone.
          yahooFinanceFactory,
          // Chain providers — public-endpoint balance + address-validator
          // dispatch for wallet sync flows.
          // STUB_CHAIN_DATA=1 registers a fixture chain provider FIRST so
          // wallet-import detection + balance fetch resolve locally instead
          // of calling blockchain.info / Etherscan / a Solana RPC. The env
          // schemas refuse STUB_CHAIN_DATA=1 in production, so a misconfigured
          // prod deploy crashes at boot rather than serving fixture balances
          // (SC-490).
          ...(process.env.STUB_CHAIN_DATA === '1' ? [chainStubFactory] : []),
          etherscanFactory,
          bitcoinFactory,
          litecoinFactory,
          solanaFactory,
          tronFactory,
          tonFactory,
          // AI: STUB_AI=1 registers a fixed-payload provider FIRST so the
          // e2e suite gets deterministic screenshot-parse results without
          // an OpenAI key. The data-provider config schema refuses
          // STUB_AI=1 in production, so a misconfigured prod deploy would
          // crash at boot before this branch ever fires.
          ...(process.env.STUB_AI === '1' ? [aiStubFactory] : []),
          aiOpenAIFactory,
        ]),
        ...personalProviderFactories([
          // CEX — user-credentialed balance sync + credential validation.
          // Kraken's HistoricalPriceProvider also covers CEX-native asset
          // codes (XXBT, ZUSD, …) that DeFiLlama / CoinGecko miss.
          binanceFactory,
          coinbaseFactory,
          krakenFactory,
          bybitFactory,
          okxFactory,
          kucoinFactory,
          gateFactory,
          bitgetFactory,
          bitstampFactory,
          huobiFactory,
          mexcFactory,
          geminiFactory,
          // Brokers + fiat.
          ibkrFactory,
          wiseFactory,
          airwallexFactory,
          bunqFactory,
          fioFactory,
          investecFactory,
        ]),
      ],
    });
    // GoogleSheets — see comment in apps/backend/api/src/index.ts for
    // why it lives in its own workspace and is registered separately.
    if (loadCloudClientConfig().SCANI_DEPLOYMENT_TIER !== '2') {
      const googleSheetsProvider = googleSheetsFactory({
        db,
        redis: providerRedis,
        rateLimiterRegistry: built.rateLimiterRegistry,
      });
      built.registry.register(googleSheetsProvider);
    }
    logger.info({}, '✅ @scani/providers registry initialized');
  }

  // `maxRetriesPerRequest: null` was set because BullMQ required it for the
  // blocking commands it ran here. Since SC-518 the queue is on Postgres and
  // never touches this client, so that reason is gone — but the option is
  // still set, and `@scani/deadline` exists because of what it does: ioredis
  // only flushes its offline queue when the value is a NUMBER, so a command
  // issued while the connection is down never rejects (SC-522). Dropping it
  // would change that behaviour and has not been argued.
  const connection = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });

  // SC-327. The worker is the machine Redis runs INSIDE, so it is never the
  // one stranded by a worker replacement — the case it covers is the other
  // one: `redis-server` dying (AOF replay failure, OOM inside the machine)
  // while this process keeps running. Every job then silently stops being
  // consumed, and the heartbeat probe that would notice needs the queue it
  // cannot reach. Same detector, same grace, no extra cost.
  startRedisStrandWatchdog({
    reachability: observeRedisReachability(connection, logger, 'redis'),
    redis: connection,
    // NOT the consumer recycle: restarting the api and data-provider repairs
    // nothing when the Redis inside this machine is the thing that died.
    remedy: 'fly machine restart -a scani-worker (redis-server runs inside it)',
    onStranded: (report: StrandReport) => {
      const err = strandedRedisError(report);
      logger.error({ ...report }, err.message);
      sentryCapture(err, {
        component: 'worker',
        redis_name_resolution_failure: String(report.nameResolutionFailure),
      });
    },
  });

  // Separate publisher connection for WS job events. The original reason —
  // not interfering with BullMQ's blocking commands on `connection` — no
  // longer applies (SC-518 moved the queue to Postgres). `connection` now
  // carries the rate limiter and the reachability probe; whether the split
  // still earns its keep has not been re-argued.
  const publisher = connection.duplicate();
  Container.get(RedisRealtimeUpdatesService).configure(publisher);
  Container.get(RedisLifecyclePublisher).configure(publisher);
  const outboxLoop = await startOutboxDispatchLoop(connection);
  // SC-518: the per-resource lock moved to Postgres. NOT a pg_advisory_lock,
  // despite cron-lock.ts nearby using one — an advisory lock is held until the
  // session releases it or the connection dies, while this lock needs a TTL. A
  // worker that HANGS keeps a healthy connection, so it would hold an advisory
  // lock forever, and holding-price-update skips when locked. See the class.
  Container.get(PostgresResourceLock).configure(env.DATABASE_URL);

  // Make the Redis-backed rate limiter the default for every limiter
  // constructed downstream. Without this, N workers each get their own
  // full upstream-API budget.
  setSharedRedis(connection);

  // Producer side: QueueClient lets processors chain-enqueue follow-up
  // jobs (e.g., wallet-import → transaction-import per account).
  Container.get(QueueClient).configure({ connection: env.DATABASE_URL });
  // SC-298. All four, because this process uses all four: it consumes user
  // jobs (lifecycle mirror), runs the scheduled processors (advisory lock and
  // heartbeat writer) and chain-enqueues follow-on work (enqueue mirror).
  // Each registers as a decorator side-effect of `import '@scani/jobs'`, and
  // each fails SILENTLY when absent — a scheduled job with no lock does not
  // skip, it races, which is the opposite of what the lock exists for.
  //
  // Same caveat as the api's: this worker also imports `SCHEDULED_JOB_DESCRIPTORS`
  // by name from that module, so removing the bare side-effect import would not
  // trip this. It catches the registration being genuinely absent, and it states
  // in code which bindings this process depends on.
  Container.set(FAILURE_EXPLAINER, new ProviderFailureExplainer());
  assertQueueBindings([
    'enqueue-mirror',
    'lifecycle-mirror',
    'job-lock',
    'heartbeat-writer',
    'failure-explainer',
  ]);
  // SC-1745: a completed user job precomputes its owner's Home returns into
  // the cache the api reads first, once that user's writes settle.
  Container.set(
    LIFECYCLE_MIRROR,
    new PrecomputingLifecycleMirror(
      Container.get(LIFECYCLE_MIRROR),
      new ReturnsPrecomputeScheduler((userId) =>
        precomputeHomeReturns(userId, { hasMemory: () => hasMemoryForReturns() })
      )
    )
  );

  // Consumer side: WorkerClient owns the BullMQ Worker + dispatch table
  // + DLQ push on terminal failure.
  const workerClient = Container.get(WorkerClient);
  // Default the cron cap to half the global pool so user jobs always
  // have headroom even when the hourly tide arrives. Explicit 0 → no
  // cap (legacy behaviour); explicit value → use as-is.
  const cronConcurrency =
    env.WORKER_CONCURRENCY_CRON ?? Math.max(1, Math.ceil(env.WORKER_CONCURRENCY / 2));
  workerClient.configure({
    connection: env.DATABASE_URL,
    concurrency: env.WORKER_CONCURRENCY,
    cronConcurrency: cronConcurrency > 0 ? cronConcurrency : undefined,
  });

  // Sentry capture is application policy, not framework concern. The
  // hook fires only on terminal failure (after BullMQ exhausts retries)
  // and only for non-UnrecoverableError causes (those are user-facing
  // by-design failures, surfaced via /jobs UI — paging Sentry would
  // bury real bugs in noise).
  workerClient.onTerminalFailure((job, err) => {
    sentryCapture(err, {
      jobName: job.name,
      jobId: String(job.id ?? 'unknown'),
    });
  });

  // Register every @Service-resolved processor with the WorkerClient
  // dispatch table. Side-effect imports above ensure the @Service
  // decorators have run and the classes are in the Container.
  const processors = resolveProcessors();
  for (const processor of [...processors, ...resolveGroups(processors)]) {
    workerClient.register(processor);
  }

  // Block scheduler registration until the canary tables are visible.
  // CI's migrate job runs before this deploy step, but Neon's
  // autoscaling-from-zero compute can lag — so the worker would fire
  // its * * * * * reconcilers against an empty schema and pile up DLQ
  // entries. Polling for to_regclass(...) waits for the migration to
  // become visible without needing migration files in the binary.
  logger.info({}, '⏳ Awaiting schema readiness before scheduler registration');
  await awaitSchemaReady();
  logger.info({}, '✅ Schema ready');

  // Reconcile repeatable schedules (upsert wanted, remove orphans).
  // Without orphan removal, deleted descriptors keep firing forever.
  //
  // A demo instance runs the reset and NOTHING ELSE (SC-466). Every other
  // schedule actively damages the seeded dataset — hourly pricing overwrites
  // the seeded `token_prices` series with real quotes, the balance syncs reach
  // for chains and exchanges behind accounts that were invented, and the
  // nightly rollup recomputes `portfolio_value_daily` over transactions nobody
  // made. `upsertAll` reconciles rather than merges, so passing the short list
  // also removes whatever a previous boot armed.
  const demoMode = isDemoModeRequested(process.env);

  // A demo deployment runs the published images and has no checkout to seed
  // from, so the worker fills an empty demo database before it arms anything
  // (SC-467). Without this the api — which refuses to boot against a database
  // that has not been shown to be a demo — crash-loops until 06:00 UTC, and a
  // freshly deployed demo.scani.xyz serves nothing for up to a day. A no-op
  // when the persona is already there; the daily reset owns re-anchoring.
  if (demoMode) {
    await ensureDemoDatasetSeeded();
  }

  const schedules = demoMode ? [DEMO_RESET_SCHEDULE] : SCHEDULED_JOB_DESCRIPTORS;
  await Container.get(JobScheduler).upsertAll(schedules);

  await workerClient.start();

  // SC-1144. Lets the api cut the idle wait short after a user enqueues, so a
  // job added while the compute is suspended does not wait for the 900s timer.
  // Opt-in, and a failure to bind is logged rather than fatal: without it jobs
  // still start, just at the next poll.
  if (env.WORKER_WAKE_PORT && env.JOBS_HMAC_SECRET) {
    try {
      serveWorkerWake({
        port: env.WORKER_WAKE_PORT,
        hostname: '::',
        secret: env.JOBS_HMAC_SECRET,
        onWake: () => workerClient.wake(),
        version: servedVersion(Bun.env.SERVICE_VERSION),
      });
      logger.info({ port: env.WORKER_WAKE_PORT }, '⏰ Wake endpoint listening');
    } catch (err) {
      logger.error(
        { port: env.WORKER_WAKE_PORT, error: err instanceof Error ? err.message : String(err) },
        'Wake endpoint could not bind — jobs start at the next poll instead'
      );
    }
  } else if (env.WORKER_WAKE_PORT) {
    logger.warn({}, 'WORKER_WAKE_PORT set without JOBS_HMAC_SECRET — no wake endpoint');
  }

  // --- Data-provider re-probe ----------------------------------------------
  // Background re-probe so a transient unavailability at boot doesn't
  // latch the worker into a degraded state forever. The threshold — not
  // the probe — is what stops a deploy cutover paging us; see
  // `DataProviderHealthMonitor` for the reasoning.
  new DataProviderHealthMonitor({
    initiallyReachable: dataProviderReachable,
    onCycleFailed: ({ url, error, status, consecutiveFailures }) => {
      logger.warn(
        { url, error, status, consecutiveFailures },
        '⚠️  Data-provider unreachable (in re-probe)'
      );
    },
    onOutage: ({ error, status, consecutiveFailures }) => {
      sentryCapture(
        new Error(
          `data-provider unreachable for ${consecutiveFailures} consecutive probes: ${error ?? status}`
        ),
        { component: 'worker', kind: 'data-provider-reprobe-failed' }
      );
    },
    onRecovered: ({ url, failedCycles }) => {
      logger.info({ url, failedCycles }, '☁️  Data-provider reachable (recovered)');
    },
  }).start();

  // --- Redis liveness monitor ----------------------------------------------
  // ioredis retries forever on Redis loss by default; the worker process
  // stays alive but BullMQ's blocking consumer can't recover. Without an
  // explicit health gate, a multi-hour Upstash outage looks identical to
  // "everything is fine" from Fly's side. The monitor pings Redis every
  // 30s; after 3 consecutive failures (~90s of degradation) we exit so
  // Fly restarts the machine and the new process re-establishes the
  // connection from scratch.
  const REDIS_PING_INTERVAL_MS = 30_000;
  const REDIS_PING_TIMEOUT_MS = 5_000;
  const REDIS_MAX_CONSECUTIVE_FAILURES = 3;
  let consecutiveFailures = 0;
  const redisMonitor = setInterval(() => {
    void (async () => {
      try {
        const ping = connection.ping();
        const result = await Promise.race([
          ping,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('redis ping timed out')), REDIS_PING_TIMEOUT_MS)
          ),
        ]);
        if (result === 'PONG') {
          if (consecutiveFailures > 0) {
            logger.info({ previousFailures: consecutiveFailures }, '✅ Redis liveness restored');
          }
          consecutiveFailures = 0;
          return;
        }
        throw new Error(`unexpected ping response: ${String(result)}`);
      } catch (err) {
        consecutiveFailures++;
        const message = err instanceof Error ? err.message : String(err);
        logger.warn({ consecutiveFailures, error: message }, '⚠️ Redis liveness ping failed');
        if (consecutiveFailures >= REDIS_MAX_CONSECUTIVE_FAILURES) {
          logger.fatal(
            {
              consecutiveFailures,
              thresholdMs: REDIS_PING_INTERVAL_MS * REDIS_MAX_CONSECUTIVE_FAILURES,
            },
            '💀 Redis unreachable for ' +
              `${(REDIS_PING_INTERVAL_MS * REDIS_MAX_CONSECUTIVE_FAILURES) / 1000}s — ` +
              'exiting so Fly restarts the machine'
          );
          sentryCapture(err instanceof Error ? err : new Error(String(err)), {
            kind: 'redis-liveness-exhausted',
            consecutiveFailures: String(consecutiveFailures),
          });
          await flushSentry(2000);
          process.exit(1);
        }
      }
    })();
  }, REDIS_PING_INTERVAL_MS);
  redisMonitor.unref?.();

  // --- Graceful shutdown ---------------------------------------------------
  // Drain budget — must be < `kill_timeout` in fly.toml minus a margin for
  // the post-drain steps (queueClient close, Redis quit, Sentry flush ≈ 3s).
  // Fly's own default is 5s, not 30s: without the fly.toml key the machine
  // was killed before this budget ran out (SC-1454).
  const DRAIN_TIMEOUT_MS = 25_000;
  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const startedAt = Date.now();
    logger.warn(
      { signal, drainTimeoutMs: DRAIN_TIMEOUT_MS },
      '🛑 Shutdown signal received — draining worker'
    );
    try {
      // Race the graceful close against the drain budget. On timeout we
      // force-close: WorkerClient moves each still-running job back to
      // `waiting` with its lock token, so the next boot picks it up at once
      // and no attempt or stall is spent (SC-1146). The handlers are not
      // cancelled; they die with the process. Only a process that dies
      // without reaching this leaves jobs to the stalled check.
      const drainResult = await Promise.race([
        workerClient.close(false).then(() => 'drained' as const),
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), DRAIN_TIMEOUT_MS)),
      ]);
      if (drainResult === 'timeout') {
        logger.warn(
          { elapsedMs: Date.now() - startedAt },
          '⏱️ Drain budget exceeded — force-closing worker. In-flight jobs go back to waiting for the next boot.'
        );
        await workerClient.close(true).catch((err) => {
          logger.error({ err }, 'Force-close threw');
        });
      } else {
        logger.info({ elapsedMs: Date.now() - startedAt }, '✅ Worker drained cleanly');
      }

      await Container.get(QueueClient).close();
      await outboxLoop.stop();
      await publisher.quit();
      await connection.quit();
      await flushSentry(2000);
      logger.info({ totalShutdownMs: Date.now() - startedAt }, '✅ Shutdown complete');
      process.exit(0);
    } catch (err) {
      logger.error({ error: err, elapsedMs: Date.now() - startedAt }, '❌ Error during shutdown');
      await flushSentry(2000);
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  // Survive transient postgres.js socket drops. Neon's pooled endpoint
  // closes idle TCP connections on its own clock; the driver then
  // tries to write Sync to a half-closed socket and dereferences a
  // null `write` (`TypeError: null is not an object (evaluating
  // 'v.write')` — Sentry, 2026-05-07 03:31 UTC). Bubbled all the way
  // up, that took down the worker mid-cron. The match lives in
  // `lib/postgres-transient-error.ts`, and why it no longer names `v` (SC-1231).
  //
  // postgres.js auto-reconnects on the next query, so logging+swallowing
  // here lets the next BullMQ job re-acquire a fresh connection from
  // the pool. We still report to Sentry so a rising error rate is
  // visible, and we still exit on truly fatal errors (any non-Postgres
  // / non-write-after-close TypeError) so we don't paper over real bugs.
  process.on('uncaughtException', (error: Error) => {
    if (isPostgresTransientError(error.message)) {
      logger.warn(
        { error: error.message },
        '⚠️ Transient postgres connection error — driver will reconnect'
      );
      sentryCapture(error);
      return;
    }
    logger.error({ error }, '💥 Unhandled exception in worker — exiting');
    sentryCapture(error);
    void flushSentry(2000).then(() => process.exit(1));
  });
  process.on('unhandledRejection', (reason: unknown) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    if (isPostgresTransientError(err.message)) {
      logger.warn({ error: err.message }, '⚠️ Transient postgres rejection — driver will reconnect');
      sentryCapture(err);
      return;
    }
    logger.error({ error: err }, '💥 Unhandled rejection in worker — exiting');
    sentryCapture(err);
    void flushSentry(2000).then(() => process.exit(1));
  });
}

main().catch(async (error) => {
  logger.error({ error }, '💥 Unhandled error in worker');
  sentryCapture(error);
  await flushSentry(2000);
  process.exit(1);
});
