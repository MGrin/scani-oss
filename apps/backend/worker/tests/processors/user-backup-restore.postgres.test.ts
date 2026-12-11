import { expect, spyOn, test } from 'bun:test';
import { StorageFacade } from '@scani/cloud-client/facades/storage-facade';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import {
  BackupRestorer,
  BackupWriter,
  backupLine,
  backupRecords,
  PriceHubResolver,
} from '@scani/domain/services';
import {
  PORTFOLIO_HISTORY_BACKFILL,
  USER_BACKUP_RESTORE,
  UserJobEnqueueMirror,
  UserJobLifecycleMirror,
} from '@scani/jobs';
import type { HistoricalPriceProvider } from '@scani/providers/core/capabilities';
import { ProviderRegistry } from '@scani/providers/core/registry';
import {
  BullMqEnqueueService,
  ENQUEUE_MIRROR,
  LIFECYCLE_MIRROR,
  QueueClient,
  RedisLifecyclePublisher,
  WorkerClient,
  WorkerWakeClient,
} from '@scani/queue';
import { RedisRealtimeUpdatesService } from '@scani/realtime';
import { eq, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Container } from 'typedi';
import { restoreContainerAfterAll } from '../../../../../packages/business/domain/test/helpers/container';
import { makeUser } from '../../../../../packages/business/domain/test/helpers/factories';
import { makeToken } from '../../../../../packages/business/domain/test/helpers/factories-extra';
import { withRolloverFixture } from '../../../../../packages/business/domain/test/helpers/rollover';
import { PortfolioHistoryBackfillProcessor } from '../../src/processors/portfolio-history-backfill';
import { UserBackupRestoreProcessor } from '../../src/processors/user-backup-restore';

restoreContainerAfterAll();

async function eventually<T>(read: () => Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = performance.now() + 15000;
  do {
    const value = await read();
    if (accept(value)) return value;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error('Owned worker did not reach its expected state in 15s');
}

test('actual A queue terminally refuses true while false restore and normal history processor complete', async () => {
  if (Bun.env.SCANI_ROLLOVER_WORKER_TEST_CHILD !== '1') {
    const url = new URL(Bun.env.DATABASE_URL!);
    expect(['localhost', '127.0.0.1']).toContain(url.hostname);
    const database = `rollover_worker_${crypto.randomUUID().replaceAll('-', '')}`;
    await getDb().execute(sql.raw(`CREATE DATABASE "${database}"`));
    url.pathname = `/${database}`;
    const env = {
      ...Bun.env,
      NODE_ENV: 'test',
      DATABASE_URL: url.href,
      SCANI_ROLLOVER_WORKER_TEST_CHILD: '1',
    };
    const cwd = new URL('../../../../../', import.meta.url).pathname;
    const report = `${Bun.env.TMPDIR ?? '/tmp'}/${database}.xml`;
    // The full suite's heap can correctly stop a real history processor before its first chunk.
    const signal = AbortSignal.timeout(25_000);
    for (const cmd of [
      [Bun.argv[0]!, 'scripts/migrate.ts'],
      [
        Bun.argv[0]!,
        'test',
        '--preload',
        './packages/business/domain/test-preload.ts',
        '--preload',
        './apps/frontend/app/tests/i18n-preload.ts',
        '--timeout',
        '30000',
        '--reporter=junit',
        `--reporter-outfile=${report}`,
        import.meta.path,
      ],
    ]) {
      const child = Bun.spawn(cmd, { cwd, env, signal, stdout: 'pipe', stderr: 'pipe' });
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      console.info(stdout);
      console.error(stderr);
      expect(exit, stdout + stderr).toBe(0);
      if (cmd[1] === 'test') expect(stdout).toContain('rollover-A-worker-evidence');
    }
    const xml = await Bun.file(report).text();
    expect(xml.match(/<testcase\b/g)).toHaveLength(1);
    expect(xml).not.toMatch(/<(?:failure|error|skipped)\b/);
    console.info('rollover-A-isolated-worker-junit', xml);
    return;
  }
  await withRolloverFixture(async (f, db) => {
    const allowed = await makeUser(db),
      refused = await makeUser(db);
    const [fiat] = await db
      .select()
      .from(schema.tokenTypes)
      .where(eq(schema.tokenTypes.code, 'fiat'));
    let [usd] = await db
      .select()
      .from(schema.tokens)
      .where(sql`symbol='USD' and type_id=${fiat!.id}::uuid and market_segment is null`);
    const createdUsd = !usd;
    usd ??= await makeToken(db, {
      typeId: fiat!.id,
      symbol: 'USD',
      name: 'Synthetic USD',
      marketSegment: null,
    });
    await db
      .update(schema.users)
      .set({ baseCurrencyId: usd.id })
      .where(eq(schema.users.id, f.user.id));
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    await f.row({ quantity: '100', kind: 'deposit', ledgerKind: 'inflow', occurredAt: today });
    await f.row({ quantity: '-7', categoryId: f.food.id, occurredAt: today });
    await db.insert(schema.monthlyCategoryBudgets).values({
      userId: f.user.id,
      categoryId: f.food.id,
      tokenId: f.token.id,
      month: today.toISOString().slice(0, 7) + '-01',
      limit: '100',
      rolloverEnabled: false,
    });
    const file = await new BackupWriter().file(f.user.id);
    const records = await Array.fromAsync(backupRecords(file.bytes));
    expect(records[0]).toMatchObject({ type: 'header', version: 5 });
    const enabled = records.map((record) =>
      record.type === 'row' && record.table === 'monthly_category_budgets'
        ? { ...record, row: { ...record.row, rolloverEnabled: true } }
        : record
    );
    const uploads = new Map([
      ['temp/synthetic/false.gz', file.bytes],
      ['temp/synthetic/true.gz', Bun.gzipSync(enabled.map(backupLine).join(''))],
    ]);
    const deleted: string[] = [];
    let storageWrites = 0;
    Container.set(StorageFacade, {
      read: async (key: string) => {
        const bytes = uploads.get(key);
        if (!bytes) throw new Error('Unknown synthetic upload');
        return bytes;
      },
      write: async () => {
        storageWrites++;
      },
      delete: async (key: string) => {
        deleted.push(key);
        uploads.delete(key);
      },
    } as unknown as StorageFacade);
    const providers = new ProviderRegistry();
    const synthetic: HistoricalPriceProvider = {
      providerKey: 'synthetic-rollover',
      capabilities: ['current-price', 'historical-price'],
      canPrice: () => true,
      fetchCurrentPrice: async (token) => ({
        tokenId: token.id,
        baseTokenId: usd!.id,
        price: '1',
        barDay: null,
        timestamp: new Date(),
        source: 'synthetic-rollover',
      }),
      fetchHistoricalPrice: async (token, at) => ({
        tokenId: token.id,
        baseTokenId: usd!.id,
        price: '1',
        barDay: at.toISOString().slice(0, 10),
        timestamp: at,
        source: 'synthetic-rollover',
      }),
    };
    providers.register(synthetic);
    Container.set(ProviderRegistry, providers);
    Container.set(PriceHubResolver, new PriceHubResolver());
    Container.set(RedisLifecyclePublisher, new RedisLifecyclePublisher());
    Container.set(RedisRealtimeUpdatesService, new RedisRealtimeUpdatesService());
    Container.set(WorkerWakeClient, new WorkerWakeClient());
    const restorer = new BackupRestorer();
    Container.set(BackupRestorer, restorer);
    Container.set(ENQUEUE_MIRROR, new UserJobEnqueueMirror());
    Container.set(LIFECYCLE_MIRROR, new UserJobLifecycleMirror());
    const queueClient = new QueueClient(),
      worker = new WorkerClient();
    Container.set(QueueClient, queueClient);
    const enqueue = new BullMqEnqueueService();
    Container.set(BullMqEnqueueService, enqueue);
    const queueName = 'synthetic-rollover-' + crypto.randomUUID();
    const config = { connection: Bun.env.DATABASE_URL!, queueName, dlqName: queueName + '-dlq' };
    const queue = queueClient.configure(config);
    worker.configure({ ...config, concurrency: 1 });
    worker.register(new UserBackupRestoreProcessor());
    worker.register(new PortfolioHistoryBackfillProcessor());
    let trueActive = false,
      trueCatalogReads = 0,
      trueTargetWrites = 0;
    const restore = restorer.restore.bind(restorer);
    const restoreSpy = spyOn(restorer, 'restore').mockImplementation(
      async (...args: Parameters<typeof restorer.restore>) => {
        trueActive = args[0] === refused.id;
        try {
          return await restore(...args);
        } finally {
          trueActive = false;
        }
      }
    );
    const select = db.select.bind(db),
      transaction = db.transaction.bind(db);
    const selectSpy = spyOn(db, 'select').mockImplementation(((
      ...args: Parameters<typeof db.select>
    ) => {
      if (trueActive) trueCatalogReads++;
      return select(...args);
    }) as typeof db.select);
    const transactionSpy = spyOn(db, 'transaction').mockImplementation((work, config) =>
      transaction(async (tx) => {
        const execute = tx.execute.bind(tx);
        spyOn(tx, 'execute').mockImplementation((async (
          query: Parameters<typeof tx.execute>[0]
        ) => {
          const text = new PgDialect().sqlToQuery(
            typeof query === 'string' ? sql.raw(query) : query.getSQL()
          ).sql;
          if (trueActive && /\b(insert into|update|delete from)\b/i.test(text)) trueTargetWrites++;
          return execute(query);
        }) as unknown as typeof tx.execute);
        return work(tx);
      }, config)
    );
    try {
      const pending = await queue.add(
        'synthetic-pending',
        { retained: true },
        { jobId: 'original-pending-id', delay: 86400000 }
      );
      await worker.start();
      const trueId = await enqueue.add(
        USER_BACKUP_RESTORE,
        { userId: refused.id, requestId: crypto.randomUUID(), r2Key: 'temp/synthetic/true.gz' },
        { attempts: 3, removeOnFail: false }
      );
      let trueJob = await eventually(
        () => queue.getJob(trueId),
        (asyncPlaceholder) => Boolean(asyncPlaceholder)
      );
      await eventually(
        () => trueJob!.getState(),
        (state) => state === 'failed'
      );
      trueJob = (await queue.getJob(trueId))!;
      trueActive = false;
      expect(trueJob!.attemptsMade).toBe(1);
      expect(trueJob!.failedReason).toContain('cannot restore enabled rollover');
      expect(trueCatalogReads).toBe(0);
      expect(trueTargetWrites).toBe(0);
      expect(storageWrites).toBe(0);
      expect(deleted).toEqual([]);
      expect(
        await db
          .select()
          .from(schema.monthlyCategoryBudgets)
          .where(eq(schema.monthlyCategoryBudgets.userId, refused.id))
      ).toHaveLength(0);
      const falseId = await enqueue.add(
        USER_BACKUP_RESTORE,
        { userId: allowed.id, requestId: crypto.randomUUID(), r2Key: 'temp/synthetic/false.gz' },
        { removeOnComplete: false }
      );
      const falseJob = (await queue.getJob(falseId))!;
      await eventually(
        () => falseJob.getState(),
        (state) => state === 'completed'
      );
      const history = await eventually(
        () => queue.getJobs(['waiting', 'active', 'completed', 'failed', 'delayed']),
        (jobs) =>
          jobs.some(
            (job) => job.name === PORTFOLIO_HISTORY_BACKFILL.name && job.data.userId === allowed.id
          )
      );
      let followup = history.find(
        (job) => job.name === PORTFOLIO_HISTORY_BACKFILL.name && job.data.userId === allowed.id
      )!;
      await eventually(
        () => followup.getState(),
        (state) => state === 'completed' || state === 'failed'
      );
      followup = (await queue.getJob(followup.id!))!;
      expect(await followup.getState()).toBe('completed');
      expect(followup.returnvalue).toMatchObject({
        deferredAtDayOffset: null,
        rollup: { errorCount: 0, usersProcessed: 1 },
      });
      expect(followup.returnvalue.rollup.daysComputed).toBeGreaterThan(0);
      const [saved] = await db
        .select()
        .from(schema.monthlyCategoryBudgets)
        .where(eq(schema.monthlyCategoryBudgets.userId, allowed.id));
      expect(saved).toMatchObject({ limit: '100', rolloverEnabled: false });
      expect(deleted).toEqual(['temp/synthetic/false.gz']);
      expect(await pending.getState()).toBe('delayed');
      expect(pending.data).toEqual({ retained: true });
      console.info(
        'rollover-A-worker-evidence',
        JSON.stringify({
          queueName,
          trueJob: {
            id: trueId,
            data: trueJob!.data,
            state: await trueJob!.getState(),
            attempts: trueJob!.attemptsMade,
            failure: trueJob!.failedReason,
            catalogReads: trueCatalogReads,
            targetWrites: trueTargetWrites,
          },
          falseJob: { id: falseId, data: falseJob.data, state: await falseJob.getState() },
          history: {
            id: followup.id,
            data: followup.data,
            state: await followup.getState(),
            result: followup.returnvalue,
          },
          pending: { id: pending.id, data: pending.data, state: await pending.getState() },
          storageWrites,
          deleted,
        })
      );
    } finally {
      trueActive = false;
      restoreSpy.mockRestore();
      selectSpy.mockRestore();
      transactionSpy.mockRestore();
      await worker.close();
      await queueClient.close();
      await db.delete(schema.users).where(eq(schema.users.id, allowed.id));
      await db.delete(schema.users).where(eq(schema.users.id, refused.id));
      if (createdUsd) {
        await db
          .update(schema.users)
          .set({ baseCurrencyId: null })
          .where(eq(schema.users.id, f.user.id));
        await db.delete(schema.tokens).where(eq(schema.tokens.id, usd.id));
      }
    }
  });
});
