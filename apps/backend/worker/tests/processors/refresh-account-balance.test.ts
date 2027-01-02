/**
 * SC-1545. The same defect as `holding-price-update`, one processor over: a
 * refresh for an account or holding that is gone threw a plain Error whose
 * message carried the account's uuid, was retried, and was dead-lettered.
 *
 * The lock and the use case are stubbed: what is under test is what the
 * processor makes of the refusal, and that it still lets go of the lock.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { RecordNotAccessibleError, RefreshAccountBalanceUseCase } from '@scani/domain';
import { HoldingRepository, PortfolioValueDailyRepository } from '@scani/domain/repositories';
import { PortfolioValueCache } from '@scani/domain/services';
import { restoreContainerAfterAll } from '@scani/domain/test-helpers';
import { ReconcilePaymentsUseCase } from '@scani/domain/use-cases';
import type { RefreshAccountBalanceJob } from '@scani/jobs';
import { ProviderError, REQUEST_TIMEOUT_ERROR } from '@scani/providers/core';
import {
  BullMqEnqueueService,
  jobDeathReason,
  PostgresResourceLock,
  type ProcessorContext,
  QueueClient,
  UnrecoverableError,
  userFacingMessage,
} from '@scani/queue';
import { Container } from 'typedi';
import { describeRefusedRecord } from '../../src/lib/request-refusal';
import { RefreshAccountBalanceProcessor } from '../../src/processors/refresh-account-balance';

restoreContainerAfterAll();

const JOB: RefreshAccountBalanceJob = {
  userId: 'user-1',
  requestId: 'req-1',
  accountId: 'acct-1',
  holdingId: 'holding-1',
};

const CTX = { job: { id: 'job-1' } } as unknown as ProcessorContext;

class TestableProcessor extends RefreshAccountBalanceProcessor {
  run(data: RefreshAccountBalanceJob) {
    return this.handle(data, CTX);
  }
}

let released = 0;
afterEach(() => {
  released = 0;
});

async function failureOf(error: unknown): Promise<unknown> {
  Container.set(PostgresResourceLock, {
    acquire: async () => ({
      ok: true,
      release: async () => {
        released += 1;
      },
    }),
  } as unknown as PostgresResourceLock);
  Container.set(RefreshAccountBalanceUseCase, {
    execute: async () => {
      throw error;
    },
  } as unknown as RefreshAccountBalanceUseCase);
  try {
    await new TestableProcessor().run(JOB);
  } catch (err) {
    return err;
  }
  throw new Error('expected the processor to throw');
}

describe('RefreshAccountBalanceProcessor error classification', () => {
  test('an account that is gone fails on the first attempt, with no id in the sentence', async () => {
    const err = await failureOf(
      new RecordNotAccessibleError('account', 'Account acct-1 not found or not owned by user')
    );
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(userFacingMessage(err)).toBe(describeRefusedRecord('account'));
    expect((err as Error).message).not.toContain('acct-1');
    expect(released).toBe(1);
  });

  test('a holding that is gone fails on the first attempt', async () => {
    const err = await failureOf(
      new RecordNotAccessibleError('holding', 'Holding not found or not owned by user')
    );
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(userFacingMessage(err)).toBe(describeRefusedRecord('holding'));
    expect(released).toBe(1);
  });

  test('CONTROL: a provider that could not be reached keeps its class, so it is still retried', async () => {
    const err = await failureOf(new Error('socket hang up'));
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    expect((err as Error).message).toBe('socket hang up');
    expect(userFacingMessage(err)).toBeNull();
    expect(released).toBe(1);
  });
});

/**
 * SC-1779. An app open refreshes every account, and the hourly sync reads each
 * of them again. So an app-open refresh that times out upstream on its last
 * attempt ends user-facing, with a warning, and is not dead-lettered. A
 * user's own click still is.
 */
describe('an upstream timeout on an app-open refresh (SC-1779)', () => {
  function timeout(): Error {
    const err = new Error(
      'Request timeout after 8000ms (attempt 3/3) - URL: https://api.etherscan.io/v2/api (attempt 3/3)'
    );
    err.name = REQUEST_TIMEOUT_ERROR;
    return err;
  }

  async function failureAt(
    data: RefreshAccountBalanceJob,
    attemptsMade: number,
    error: unknown = timeout()
  ): Promise<unknown> {
    Container.set(PostgresResourceLock, {
      acquire: async () => ({ ok: true, release: async () => undefined }),
    } as unknown as PostgresResourceLock);
    Container.set(RefreshAccountBalanceUseCase, {
      execute: async () => {
        throw error;
      },
    } as unknown as RefreshAccountBalanceUseCase);
    const ctx = {
      job: { id: 'job-1', attemptsMade, opts: { attempts: 2 } },
    } as unknown as ProcessorContext;
    try {
      await new (class extends RefreshAccountBalanceProcessor {
        run() {
          return this.handle(data, ctx);
        }
      })().run();
    } catch (err) {
      return err;
    }
    throw new Error('expected the processor to throw');
  }

  const APP_OPEN: RefreshAccountBalanceJob = {
    userId: 'user-1',
    requestId: 'req-1',
    accountId: 'acct-1',
    trigger: 'app-open',
  };

  test('on its last attempt it ends user-facing, so it is not dead-lettered', async () => {
    const err = await failureAt(APP_OPEN, 1);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(userFacingMessage(err)).toContain('hourly sync');
    expect(jobDeathReason(err, true)).toBe('source_unavailable');
  });

  test('an earlier attempt keeps the timeout, so the job is still retried', async () => {
    const err = await failureAt(APP_OPEN, 0);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    expect((err as Error).name).toBe(REQUEST_TIMEOUT_ERROR);
  });

  test("CONTROL: a user's own click that times out is still dead-lettered", async () => {
    const err = await failureAt({ ...APP_OPEN, trigger: undefined, holdingId: 'holding-1' }, 1);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
  });

  test.each([['app-open' as const], [undefined]])(
    'a report still being built on the last attempt reads as try later (trigger %s)',
    async (trigger) => {
      const pending = new ProviderError('generating', 'retryable', 'ibkr', { reportPending: true });
      const err = await failureAt({ ...APP_OPEN, trigger }, 1, pending);
      expect(err).toBeInstanceOf(UnrecoverableError);
      expect(jobDeathReason(err, true)).toBe('source_unavailable');
      expect(userFacingMessage(err)).toContain('balances are unchanged');
      expect(await failureAt({ ...APP_OPEN, trigger }, 0, pending)).toBe(pending);
    }
  );

  test('CONTROL: another failure on an app-open refresh is still dead-lettered', async () => {
    const err = await failureAt(APP_OPEN, 1, new Error('HTTP 500: upstream broke'));
    expect(err).not.toBeInstanceOf(UnrecoverableError);
  });
});

/**
 * SC-1665. A refresh that read the ledger with the balance and wrote rows is
 * followed exactly as an import that wrote them: the chart rebuild is queued
 * and the bills those rows pay are matched.
 */
describe('a refresh whose ledger read wrote rows', () => {
  function refreshWriting(
    ledger: { transactions: number } | null,
    historyMovedFrom: string | null = null
  ) {
    const queued: string[] = [];
    const reconciled: string[] = [];
    Container.set(PostgresResourceLock, {
      acquire: async () => ({ ok: true, release: async () => undefined }),
    } as unknown as PostgresResourceLock);
    Container.set(RefreshAccountBalanceUseCase, {
      execute: async () => ({
        accountId: 'acct-1',
        source: 'exchange',
        historyMovedFrom,
        ledger: ledger && {
          ...ledger,
          source: 'airwallex-api',
          earliestWrittenAt: new Date().toISOString(),
          warnings: [],
          warningDetails: [],
        },
      }),
    } as unknown as RefreshAccountBalanceUseCase);
    Container.set(PortfolioValueCache, {
      bust: async () => undefined,
    } as unknown as PortfolioValueCache);
    Container.set(PortfolioValueDailyRepository, {
      findLatestSnapshotDate: async () =>
        new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
    } as unknown as PortfolioValueDailyRepository);
    Container.set(HoldingRepository, {
      findRolledUpCreatedAfter: async () => [],
    } as unknown as HoldingRepository);
    Container.set(QueueClient, {
      get: () => ({ getJobState: async () => 'unknown', getJob: async () => undefined }),
    } as unknown as QueueClient);
    Container.set(BullMqEnqueueService, {
      add: async (descriptor: { name: string }) => {
        queued.push(descriptor.name);
      },
    } as unknown as BullMqEnqueueService);
    Container.set(ReconcilePaymentsUseCase, {
      execute: async (userId: string) => {
        reconciled.push(userId);
        return { scanned: 0, matched: 0 };
      },
    } as unknown as ReconcilePaymentsUseCase);
    return { run: () => new TestableProcessor().run(JOB), queued, reconciled };
  }

  test('rows written: the rebuild is queued and the bills are matched', async () => {
    const { run, queued, reconciled } = refreshWriting({ transactions: 3 });
    await run();
    expect(queued).toEqual(['portfolio-history-backfill']);
    expect(reconciled).toEqual(['user-1']);
  });

  test('no ledger read, but a first balance that moves earlier days: the rebuild is queued', async () => {
    const from = new Date(Date.now() - 40 * 86_400_000).toISOString();
    const { run, queued, reconciled } = refreshWriting(null, from);
    await run();
    expect(queued).toEqual(['portfolio-history-backfill']);
    expect(reconciled).toEqual([]);
  });

  test('control: no ledger read, nothing follows', async () => {
    const { run, queued, reconciled } = refreshWriting(null);
    await run();
    expect(queued).toEqual([]);
    expect(reconciled).toEqual([]);
  });
});

describe('RefreshAccountBalanceProcessor — provider refusal (SC-1782)', () => {
  test('a cooldown stops queue retries and tells the user to wait', async () => {
    const err = await failureOf(
      new ProviderError('locked', 'rate-limited', 'ibkr', { retryAfterMs: 86_400_000 })
    );
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(userFacingMessage(err)).toContain('wait');
    expect(released).toBe(1);
  });
  test('a rejected key stops retries and asks for reconnection', async () => {
    const err = await failureOf(new ProviderError('key refused', 'auth-failed', 'ibkr'));
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(userFacingMessage(err)).toContain('reconnect');
  });
  test('a transient provider failure remains retryable', async () => {
    const error = new ProviderError('generating', 'retryable', 'ibkr');
    expect(await failureOf(error)).toBe(error);
  });
});
