process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://dummy:dummy@localhost/dummy';

import { describe, expect, test } from 'bun:test';
import Decimal from 'decimal.js';
import { Container } from 'typedi';
import { HoldingBalanceObservationRepository } from '../../../src/repositories/HoldingBalanceObservationRepository';
import { HoldingCoverageRepository } from '../../../src/repositories/HoldingCoverageRepository';
import { HoldingRepository } from '../../../src/repositories/HoldingRepository';
import { HoldingTransactionRepository } from '../../../src/repositories/HoldingTransactionRepository';
import { OpeningBalanceReconciliationService } from '../../../src/services/holdings/OpeningBalanceReconciliationService';
import { AccountClassService } from '../../../src/services/liabilities/AccountClassService';
import { BalanceAtTimeService } from '../../../src/services/pricing/BalanceAtTimeService';
import { restoreContainerAfterAll } from '../../../test/helpers/container';

// Container stubs are process-global; put back whatever this file changes
// so no later test file resolves them (SC-448).
restoreContainerAfterAll();

// Stubbed-DI pattern (see BalanceAtTimeService.test.ts for the pattern's
// rationale). We seed the Container with minimal stubs that implement
// only the methods the service touches; anything else throws if hit.

interface CapturedTx {
  userId: string;
  holdingId: string;
  tokenId: string;
  kind: string;
  quantity: string;
  occurredAt: Date;
  source: string;
  externalId: string;
  sourceMetadata?: Record<string, unknown>;
}

interface CapturedReconciliation {
  holdingId: string;
  lastReconciledAt: Date;
  openingBalanceQuantity: string | null;
  unexplainedResidual: string | null;
  reconciliationNotes: string | null;
}

function makeService(opts: {
  holding: {
    id: string;
    userId: string;
    accountId: string;
    tokenId: string;
    balance: string;
    createdAt?: Date;
    isHidden?: boolean;
  } | null;
  txSumAllTime: string;
  firstTxAt?: Date;
  // The holding's balance observations, oldest first. SC-475 moved the
  // opening stamp onto the earliest of these, and SC-481 takes the opening
  // QUANTITY from the first one, so a fixture without them exercises only
  // the observation-free path.
  observations?: Array<{ observedAt: Date; balance: string }>;
  // Real transactions the walk from the first observation back to the
  // opening has to pass through.
  txsBeforeFirstObs?: Array<{ occurredAt: Date; quantity: string; source?: string }>;
  // What `holding_coverage.history_starts_at` says: the earliest date this
  // holding's ledger SOURCE covers, or undefined for the default — no source
  // has stated one (SC-900).
  historyStartsAt?: Date;
  // The opening a previous run left, which a delete branch removes (SC-1607).
  priorOpeningAt?: Date;
  // What `holding_coverage.opening_balance_quantity` held before this run.
  previousOpening?: string;
  // Whether a row an earlier version synthesized still stands (A5).
  storedOpening?: boolean;
  // What the upsert reports it moved, when a stored row is rewritten.
  earliestChangedAt?: Date;
  // Fiat on a loan or card account: its balance is what is owed (SC-1640).
  owes?: boolean;
}): {
  service: OpeningBalanceReconciliationService;
  capturedTxs: CapturedTx[];
  capturedReconciliations: CapturedReconciliation[];
  // Exposed for SC-199: the negative branch must DELETE any row a previous
  // run left behind, so re-running repairs the ledger instead of leaving the
  // old claim standing beside the new note.
  deletes: () => number;
} {
  const capturedTxs: CapturedTx[] = [];
  const capturedReconciliations: CapturedReconciliation[] = [];

  const holdingRow = opts.holding
    ? { createdAt: opts.firstTxAt ?? new Date('2100-01-01T00:00:00Z'), ...opts.holding }
    : null;
  // Mirrors the real `HoldingRepository.findByUser` on the one axis these
  // tests turn on: hidden holdings come back only when the caller asks for
  // them. A stub that returned the holding unconditionally would let the
  // `reconcileUser` tests below pass against the enumeration SC-502 is about,
  // which is the whole thing they exist to catch.
  Container.set(HoldingRepository, {
    findById: async () => (holdingRow as never) ?? null,
    findByUser: async (_userId: string, _tx?: unknown, includeHidden = false) =>
      (holdingRow && (includeHidden || !holdingRow.isHidden) ? [holdingRow] : []) as never,
  } as unknown as HoldingRepository);

  Container.set(AccountClassService, {
    holdingMayOwe: async () => opts.owes ?? false,
  } as unknown as AccountClassService);

  const observations = opts.observations ?? [];
  Container.set(HoldingBalanceObservationRepository, {
    findExtremesForHolding: async () =>
      ({
        first: observations[0]?.observedAt ?? null,
        last: observations[observations.length - 1]?.observedAt ?? null,
      }) as never,
    findLatestAtOrAfter: async (_id: string, at: Date) =>
      (observations.find((o) => o.observedAt.getTime() >= at.getTime()) ?? null) as never,
    findLatestAtOrBefore: async () => null as never,
  } as unknown as HoldingBalanceObservationRepository);

  let deletedReconciliationOpenings = 0;
  Container.set(HoldingTransactionRepository, {
    findExtremesForHolding: async () =>
      ({
        first: opts.firstTxAt ?? null,
        last: opts.firstTxAt ?? null,
      }) as never,
    sumQuantityForHoldingUntil: async () => opts.txSumAllTime,
    bulkUpsert: async (rows: CapturedTx[]) => {
      capturedTxs.push(...rows);
      return { rows, earliestChangedAt: opts.earliestChangedAt ?? null } as never;
    },
    hasReconciliationOpening: async () => opts.storedOpening ?? false,
    findForHoldingInRange: async (_id: string, from: Date, to: Date) =>
      (opts.txsBeforeFirstObs ?? []).filter(
        (t) => t.occurredAt.getTime() > from.getTime() && t.occurredAt.getTime() <= to.getTime()
      ) as never,
    deleteReconciliationOpening: async () => {
      deletedReconciliationOpenings++;
      return opts.priorOpeningAt ?? null;
    },
  } as unknown as HoldingTransactionRepository);

  Container.set(HoldingCoverageRepository, {
    upsertReconciliation: async (row: CapturedReconciliation) => {
      capturedReconciliations.push(row);
      return row as never;
    },
    // Only `history_starts_at` and the previous opening are read; the rest of
    // the row is left off so a future reader cannot key on a column this stub
    // happens to invent.
    findByHolding: async () =>
      (opts.historyStartsAt || opts.previousOpening !== undefined
        ? {
            historyStartsAt: opts.historyStartsAt ?? null,
            openingBalanceQuantity: opts.previousOpening ?? null,
          }
        : null) as never,
  } as unknown as HoldingCoverageRepository);

  // Rebuilt per test: typedi caches by class, and a BalanceAtTimeService
  // constructed against the previous test's stubs would hold references to
  // them for the rest of the file.
  Container.set(BalanceAtTimeService, new BalanceAtTimeService());

  const service = new OpeningBalanceReconciliationService();
  Container.set(OpeningBalanceReconciliationService, service);
  return {
    service,
    capturedTxs,
    capturedReconciliations,
    deletes: () => deletedReconciliationOpenings,
  };
}

describe('OpeningBalanceReconciliationService.reconcileHolding', () => {
  test('returns null when the holding does not exist', async () => {
    const { service } = makeService({ holding: null, txSumAllTime: '0' });
    const r = await service.reconcileHolding('missing-id');
    expect(r).toBeNull();
  });

  test('returns null when the holding has no transactions', async () => {
    const { service, capturedTxs } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '5' },
      txSumAllTime: '0',
      firstTxAt: undefined,
    });
    const r = await service.reconcileHolding('h1');
    expect(r).toBeNull();
    expect(capturedTxs).toHaveLength(0);
  });

  test('marks fully-reconciled when tx sum matches holdings balance within epsilon', async () => {
    const { service, capturedTxs, capturedReconciliations } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' },
      txSumAllTime: '10',
      firstTxAt: new Date('2024-01-01T00:00:00Z'),
    });
    const r = await service.reconcileHolding('h1');
    expect(r).not.toBeNull();
    expect(r?.hasOpening).toBe(false);
    expect(r?.openingAt).toBeNull();
    // No opening tx synthesized.
    expect(capturedTxs).toHaveLength(0);
    // Coverage row written with no opening balance.
    expect(capturedReconciliations).toHaveLength(1);
    expect(capturedReconciliations[0]?.openingBalanceQuantity).toBeNull();
    expect(capturedReconciliations[0]?.reconciliationNotes).toBeNull();
  });

  test('records a positive opening in coverage and writes no row', async () => {
    const firstTxAt = new Date('2024-03-15T12:00:00Z');
    const { service, capturedTxs, capturedReconciliations } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' },
      txSumAllTime: '4',
      firstTxAt,
    });
    const r = await service.reconcileHolding('h1');
    expect(r?.hasOpening).toBe(true);
    expect(r?.computedOpening.toString()).toBe('6');
    // No row: the drift ledger carries the opening from the first reading (A5).
    expect(capturedTxs).toHaveLength(0);
    expect(r?.openingQuantity.toString()).toBe('6');
    // Dated one millisecond before the first real tx.
    expect(r?.openingAt?.getTime()).toBe(firstTxAt.getTime() - 1);
    expect(capturedReconciliations[0]?.openingBalanceQuantity).toBe('6');
    expect(capturedReconciliations[0]?.reconciliationNotes).toContain('Opening balance of 6');
  });

  test('THE DEFECT: a negative opening is NOT written to the ledger (SC-199)', async () => {
    // Production held eleven of these. `USDT -4474` asserts the user held
    // minus four thousand USDT before their history begins, which is not a
    // thing that can have been true — and cost basis reads it as a negative
    // acquisition while `BalanceAtTimeService.clamp` floors the chart at zero,
    // hiding the very discrepancy the row was invented to expose.
    const { service, capturedTxs } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '5' },
      txSumAllTime: '12',
      firstTxAt: new Date('2024-04-01T00:00:00Z'),
    });
    const r = await service.reconcileHolding('h1');

    expect(capturedTxs).toHaveLength(0);
    expect(r?.hasOpening).toBe(false);
    expect(r?.openingAt).toBeNull();
    // The gap itself is still computed and returned — not writing it to the
    // ledger is not the same as not knowing it.
    expect(new Decimal(r?.computedOpening.toString() ?? '0').toNumber()).toBe(-7);
  });

  test('...and the gap is still FLAGGED, in the column the UI already reads', async () => {
    // The half worth being careful about. Replacing a wrong number with
    // silence is this codebase's characteristic failure, and a user whose
    // balance does not reconcile has a real problem. `HoldingQueryService`
    // raises `dataIntegrity.incompleteHistory` from
    // `openingBalanceQuantity < 0` and the Data quality panel counts the same
    // predicate, so the badge the reader sees is unchanged.
    const { service, capturedReconciliations } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '5' },
      txSumAllTime: '12',
      firstTxAt: new Date('2024-04-01T00:00:00Z'),
    });
    await service.reconcileHolding('h1');

    const coverage = capturedReconciliations[0];
    expect(coverage?.openingBalanceQuantity).toBe('-7');
    expect(new Decimal(coverage?.openingBalanceQuantity ?? '0').lt(0)).toBe(true);
    // It says what is missing, not what was held.
    expect(coverage?.reconciliationNotes).toContain('Missing inflows of 7');
    expect(coverage?.reconciliationNotes).not.toContain('Synthesized');
  });

  test('re-running REPAIRS a ledger a previous run wrote a negative row into', async () => {
    // Otherwise the old claim stands beside the new note and the ledger keeps
    // asserting the impossible number forever.
    const { service, deletes } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '5' },
      txSumAllTime: '12',
      firstTxAt: new Date('2024-04-01T00:00:00Z'),
    });
    await service.reconcileHolding('h1');
    expect(deletes()).toBe(1);
  });

  // ---------------------------------------------------------------------
  // SC-475 fault A and SC-481. Both live in this service and they interact:
  // moving the stamp changes which observation is "at" the opening, which
  // changes what the right quantity is.
  // ---------------------------------------------------------------------

  test('THE DEFECT (SC-475): the opening is stamped before the first OBSERVATION, not the first tx', async () => {
    // The production shape, exactly. A daily-interest cash account is
    // observed at connect time and its first real transaction is the NEXT
    // day's accrual, so an opening at `first tx − 1ms` lands 7h08m AFTER the
    // observation that anchors every earlier date. `BalanceAtTimeService`
    // walks back only `(at, anchor]`, so it never subtracted it: the balance
    // was projected flat across the whole of prior history AND booked as a
    // fresh contribution of the same size on the same day.
    const observedAt = new Date('2026-05-17T16:51:42.148Z');
    const firstTxAt = new Date('2026-05-18T00:00:00.000Z');
    const { service, capturedTxs } = makeService({
      holding: {
        id: 'h1',
        userId: 'u1',
        accountId: 'a1',
        tokenId: 't1',
        balance: '12345.67',
        createdAt: observedAt,
      },
      txSumAllTime: '0',
      firstTxAt,
      observations: [{ observedAt, balance: '12345.67' }],
    });

    const r = await service.reconcileHolding('h1');

    expect(r?.hasOpening).toBe(true);
    expect(r?.openingAt?.getTime()).toBe(observedAt.getTime() - 1);
    // …and emphatically not the old answer.
    expect(r?.openingAt?.getTime()).not.toBe(firstTxAt.getTime() - 1);
    expect(capturedTxs).toHaveLength(0);
  });

  test('an imported trade history is UNMOVED — its first tx already precedes every observation', async () => {
    // The ten production rows that behaved correctly. The distinction is
    // mechanical, not a special case: `earliestEvidenceAt` takes the oldest
    // of first tx / first observation / holding row, and for an imported
    // brokerage history that is the first trade, exactly as before.
    const firstTxAt = new Date('2025-10-31T09:30:01.000Z');
    const observedAt = new Date('2026-05-17T14:57:00.110Z');
    const { service, capturedTxs } = makeService({
      holding: {
        id: 'h1',
        userId: 'u1',
        accountId: 'a1',
        tokenId: 't1',
        balance: '20',
        createdAt: observedAt,
      },
      txSumAllTime: '3',
      firstTxAt,
      observations: [{ observedAt, balance: '20' }],
      txsBeforeFirstObs: [{ occurredAt: firstTxAt, quantity: '3' }],
    });

    const r = await service.reconcileHolding('h1');
    expect(r?.openingAt?.getTime()).toBe(firstTxAt.getTime() - 1);
    expect(capturedTxs).toHaveLength(0);
    // 20 observed, 3 explained by the trade in between → 17 held at the open,
    // which is the same number the pre-SC-481 rule produced here.
    expect(r?.openingQuantity.toString()).toBe('17');
    expect(r?.computedOpening.toString()).toBe('17');
    expect(r?.unexplainedResidual.toString()).toBe('0');
  });

  test("THE DEFECT (SC-481): the quantity is the balance observed AT the opening, not today's", async () => {
    // The shape: a savings opening at roughly twice the balance observed
    // that same afternoon. The difference is money that arrived
    // over the following three months, swept into the opening by a quantity
    // recomputed against today's balance and retro-dated to a moment it did
    // not exist.
    const observedAt = new Date('2026-05-17T16:51:42.148Z');
    const { service, capturedTxs, capturedReconciliations } = makeService({
      holding: {
        id: 'h1',
        userId: 'u1',
        accountId: 'a1',
        tokenId: 't1',
        balance: '23456.78',
        createdAt: observedAt,
      },
      txSumAllTime: '0',
      firstTxAt: new Date('2026-05-18T00:00:00.000Z'),
      observations: [{ observedAt, balance: '12345.67' }],
    });

    const r = await service.reconcileHolding('h1');

    expect(capturedTxs).toHaveLength(0);
    expect(r?.openingQuantity.toString()).toBe('12345.67');
    // The gap is still known in full — the 11,111.11 is not lost, it is
    // refused a date it cannot support.
    expect(r?.computedOpening.toString()).toBe('23456.78');
    expect(r?.unexplainedResidual.toString()).toBe('11111.11');
    expect(capturedReconciliations[0]?.reconciliationNotes).toContain('11111.11');
  });

  test('…and where the ledger already explains the first observation, NO opening is written', async () => {
    // The same rule, other way round: a USDC holding whose transactions account for
    // its balance at the first observation, with 512.3456 arriving untracked
    // afterwards. The old rule dated all 512.3456 to 2025-12-05.
    const observedAt = new Date('2026-05-17T15:06:35.613Z');
    const firstTxAt = new Date('2025-12-05T09:14:35.000Z');
    const { service, capturedTxs, capturedReconciliations, deletes } = makeService({
      holding: {
        id: 'h1',
        userId: 'u1',
        accountId: 'a1',
        tokenId: 't1',
        balance: '512.3456',
        createdAt: observedAt,
      },
      txSumAllTime: '0',
      firstTxAt,
      observations: [{ observedAt, balance: '100' }],
      txsBeforeFirstObs: [{ occurredAt: firstTxAt, quantity: '100' }],
    });

    const r = await service.reconcileHolding('h1');

    expect(capturedTxs).toHaveLength(0);
    expect(deletes()).toBe(1);
    expect(r?.hasOpening).toBe(false);
    expect(r?.unexplainedResidual.toString()).toBe('512.3456');
    expect(capturedReconciliations[0]?.reconciliationNotes).toContain('NOT backdated');
  });

  test('a holding that has never been observed keeps the pre-SC-481 answer', async () => {
    // Manual and import-only holdings have no observation to take a quantity
    // from, so the whole gap remains the best claim available. Refusing to
    // write anything there would replace a wrong number with nothing, which
    // is the failure this service already documents at length.
    const firstTxAt = new Date('2024-03-15T12:00:00Z');
    const { service, capturedTxs } = makeService({
      holding: {
        id: 'h1',
        userId: 'u1',
        accountId: 'a1',
        tokenId: 't1',
        balance: '10',
        createdAt: firstTxAt,
      },
      txSumAllTime: '4',
      firstTxAt,
    });

    const r = await service.reconcileHolding('h1');
    expect(capturedTxs).toHaveLength(0);
    expect(r?.openingQuantity.toString()).toBe('6');
    expect(r?.unexplainedResidual.toString()).toBe('0');
  });

  test('running twice writes the same opening — the stamp does not creep', async () => {
    // `earliestEvidenceAt` is asked to exclude `reconciliation-opening` rows
    // for exactly this reason: counting its own output as evidence would put
    // each run's opening one millisecond before the last one, forever.
    const observedAt = new Date('2026-05-17T16:51:42.148Z');
    const fixture = {
      holding: {
        id: 'h1',
        userId: 'u1',
        accountId: 'a1',
        tokenId: 't1',
        balance: '23456.78',
        createdAt: observedAt,
      },
      txSumAllTime: '0',
      firstTxAt: new Date('2026-05-18T00:00:00.000Z'),
      observations: [{ observedAt, balance: '12345.67' }],
    };
    const { service, capturedTxs } = makeService(fixture);
    const first = await service.reconcileHolding('h1');
    const second = await service.reconcileHolding('h1');

    expect(capturedTxs).toHaveLength(0);
    expect(first?.openingAt?.getTime()).toBe(second?.openingAt?.getTime());
    expect(first?.openingQuantity.toString()).toBe(second?.openingQuantity.toString());
  });

  test('THE DEFECT (SC-613): a tx dated BEFORE the first observation is not double-counted', async () => {
    // Measured end-to-end on 2026-08-25 through `UpdateHoldingUseCase`, on a
    // manual USD holding created at 4,000 and edited to 2,000 answered
    // `flow`. The numbers below are that run's, not invented ones.
    //
    // The client pre-fills today's date and a date-only value becomes LOCAL
    // midnight, so the synthesized `withdraw` is stamped BEFORE the
    // observation that captured the pre-edit 4,000. The walk back from that
    // observation then subtracts a withdrawal the anchor never included, and
    // counts the same 2,000 twice: once inside the 4,000, once in the walk.
    //
    // Same edit stamped at the edit instant instead — after the observation —
    // wrote 4,000 and was correct, which is what identifies the ordering as
    // the cause rather than a straddle over a committing transaction.
    const withdrawAt = new Date('2026-08-24T12:00:00Z');
    const { service, capturedTxs } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '2000' },
      txSumAllTime: '-2000',
      firstTxAt: withdrawAt,
      observations: [
        { observedAt: new Date('2026-08-25T08:22:42.861Z'), balance: '4000' },
        { observedAt: new Date('2026-08-25T08:22:42.883Z'), balance: '2000' },
      ],
      txsBeforeFirstObs: [
        { occurredAt: withdrawAt, quantity: '-2000', source: 'user-balance-edit' },
      ],
    });

    const r = await service.reconcileHolding('h1');

    // The invariant, on the number itself: the synthesized opening plus every
    // real transaction has to come to the balance the holding actually holds.
    // A test that only asserted an opening row EXISTS passes against 6,000.
    expect(capturedTxs).toHaveLength(0);
    expect(r?.openingQuantity.toString()).toBe('4000');
    expect(new Decimal(r?.openingQuantity ?? '0').add(new Decimal('-2000')).toString()).toBe(
      '2000'
    );

    // A negative residual is not a fact either — it is the ledger claiming to
    // explain MORE balance than exists.
    expect(r?.unexplainedResidual.toNumber()).toBe(0);
  });

  test('SC-613, second reproduction: a holding created through the app', async () => {
    // The other worker's holding, made by `batchOperations.createHoldingsBatch`
    // rather than by hand: balance 500, real transactions summing -3,500, and
    // an opening of 5,000 written against a computed 4,000 — over by exactly
    // the one transaction dated at or before its first observation.
    const firstTxAt = new Date('2026-08-20T09:00:00Z');
    const { service, capturedTxs } = makeService({
      holding: { id: 'h2', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '500' },
      txSumAllTime: '-3500',
      firstTxAt,
      observations: [{ observedAt: new Date('2026-08-21T09:00:00Z'), balance: '4000' }],
      txsBeforeFirstObs: [{ occurredAt: firstTxAt, quantity: '-1000', source: 'exchange' }],
    });

    const r = await service.reconcileHolding('h2');

    expect(capturedTxs).toHaveLength(0);
    expect(r?.openingQuantity.toString()).toBe('4000');
    expect(new Decimal(r?.openingQuantity ?? '0').add(new Decimal('-3500')).toString()).toBe('500');
  });

  test('the SC-481 walk still LOWERS an opening — the bound only ever caps it', async () => {
    // The case the walk exists for, unchanged: the ledger explains the first
    // observation, and money arrived untracked afterwards. `computedOpening`
    // is 23,456.78 and the observation says 12,345.67 was there — the walk
    // must still win, or SC-481 comes back.
    const firstTxAt = new Date('2026-01-10T00:00:00Z');
    const { service, capturedTxs } = makeService({
      holding: { id: 'h3', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '23456.78' },
      txSumAllTime: '0',
      firstTxAt,
      observations: [{ observedAt: new Date('2026-01-10T12:00:00Z'), balance: '12345.67' }],
    });

    const r = await service.reconcileHolding('h3');

    expect(capturedTxs).toHaveLength(0);
    expect(r?.openingQuantity.toString()).toBe('12345.67');
    expect(r?.unexplainedResidual.toString()).toBe('11111.11');
  });

  test('respects an explicit epsilon — small diffs treated as rounding', async () => {
    const { service, capturedTxs } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10.00000001' },
      txSumAllTime: '10',
      firstTxAt: new Date('2024-01-01T00:00:00Z'),
    });
    // Default epsilon is 1e-12 — too tight, so this would synthesize.
    // Pass a looser epsilon and confirm reconciliation skips synthesis.
    const r = await service.reconcileHolding('h1', { epsilon: new Decimal('1e-6') });
    expect(r?.hasOpening).toBe(false);
    expect(capturedTxs).toHaveLength(0);
  });
  // A row an earlier version wrote is kept current exactly as before, so it
  // cannot go stale while it stands. A holding without one never gets one.
  test('a stored row is kept current, as before, and no row is ever added', async () => {
    const firstTxAt = new Date('2024-03-15T12:00:00Z');
    const holding = { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' };
    const stored = makeService({ holding, txSumAllTime: '4', firstTxAt, storedOpening: true });
    await stored.service.reconcileHolding('h1');
    expect(stored.capturedTxs).toHaveLength(1);
    expect(stored.capturedTxs[0]).toMatchObject({
      kind: 'opening_balance',
      quantity: '6',
      source: 'reconciliation-opening',
      externalId: 'opening_balance',
    });
    expect(stored.capturedTxs[0]?.occurredAt.getTime()).toBe(firstTxAt.getTime() - 1);
    expect(stored.deletes()).toBe(0);

    const fresh = makeService({ holding, txSumAllTime: '4', firstTxAt });
    await fresh.service.reconcileHolding('h1');
    await fresh.service.reconcileHolding('h1');
    expect(fresh.capturedTxs).toHaveLength(0);
    expect(fresh.deletes()).toBe(0);
  });

  test('a rewritten stored row reports the date the upsert moved, as before', async () => {
    const moved = new Date('2024-03-01T00:00:00Z');
    const { service } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' },
      txSumAllTime: '4',
      firstTxAt: new Date('2024-03-15T12:00:00Z'),
      storedOpening: true,
      // Coverage alone would read this run as unchanged and report no date.
      previousOpening: '6',
      earliestChangedAt: moved,
    });
    const r = await service.reconcileHolding('h1');
    expect(r?.openingChangedAt?.getTime()).toBe(moved.getTime());
  });

  test('a holding with rows and no reading records its computed opening in coverage only', async () => {
    const { service, capturedTxs, capturedReconciliations } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' },
      txSumAllTime: '3',
      firstTxAt: new Date('2024-03-15T12:00:00Z'),
    });
    const r = await service.reconcileHolding('h1');
    expect(capturedTxs).toHaveLength(0);
    expect(r?.openingQuantity.toString()).toBe('7');
    expect(capturedReconciliations[0]?.openingBalanceQuantity).toBe('7');
  });

  test('an opening moved in coverage only reports no date: no stored history reads it (SC-1607)', async () => {
    const fixture = {
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' },
      txSumAllTime: '4',
      firstTxAt: new Date('2024-03-15T12:00:00Z'),
    };
    const moved = await makeService({ ...fixture, previousOpening: '5' }).service.reconcileHolding(
      'h1'
    );
    expect(moved?.hasOpening).toBe(true);
    expect(moved?.openingChangedAt ?? null).toBeNull();
    const fresh = await makeService(fixture).service.reconcileHolding('h1');
    expect(fresh?.openingChangedAt ?? null).toBeNull();
  });

  test('an unchanged opening reports no date, so no rebuild is sized from it (SC-1459)', async () => {
    const r = await makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' },
      txSumAllTime: '4',
      firstTxAt: new Date('2024-03-15T12:00:00Z'),
      previousOpening: '6.000',
    }).service.reconcileHolding('h1');
    expect(r?.openingChangedAt ?? null).toBeNull();
  });
});

describe('OpeningBalanceReconciliationService.reconcileUser', () => {
  /**
   * SC-502. The user-wide enumeration used to inherit `findByUser`'s default,
   * which hides hidden holdings because that default was written for the
   * dashboard. So a hidden holding could receive an opening row through
   * `TransactionImportCoordinator` — which reconciles whatever an import
   * touched and has never filtered on `isHidden` — and then never be revisited
   * to have it corrected.
   *
   * This assertion stays meaningful after any later change to what the
   * reconciler DECIDES, because it turns on reach rather than on outcome: it
   * asserts a result came back for a hidden holding at all. The branch that
   * result came from is pinned by the test below it.
   */
  test('reaches a HIDDEN holding — the repair path can reach what it wrote (SC-502)', async () => {
    const { service } = makeService({
      holding: {
        id: 'h1',
        userId: 'u1',
        accountId: 'a1',
        tokenId: 't1',
        balance: '10',
        isHidden: true,
      },
      txSumAllTime: '4',
      firstTxAt: new Date('2024-03-15T12:00:00Z'),
    });

    const results = await service.reconcileUser('u1');

    expect(results).toHaveLength(1);
    expect(results[0]?.holdingId).toBe('h1');
  });

  test('…and REPAIRS it: a negative gap on a hidden holding deletes the stale row', async () => {
    const { service, capturedTxs, capturedReconciliations, deletes } = makeService({
      holding: {
        id: 'h1',
        userId: 'u1',
        accountId: 'a1',
        tokenId: 't1',
        balance: '0',
        isHidden: true,
      },
      // The production shape: one +4474 deposit against a balance of 0, so the
      // gap is negative and no opening row may stand (SC-199).
      txSumAllTime: '4474',
      firstTxAt: new Date('2026-07-14T15:31:54Z'),
    });

    const results = await service.reconcileUser('u1');

    expect(results[0]?.hasOpening).toBe(false);
    expect(capturedTxs).toHaveLength(0);
    expect(deletes()).toBe(1);
    expect(capturedReconciliations[0]?.openingBalanceQuantity).toBe('-4474');
    expect(capturedReconciliations[0]?.reconciliationNotes).toContain('Missing inflows');
  });

  /**
   * SC-888 — why the queue's `fee` answer writes no `kind='fee'` row.
   *
   * The declared path (SC-857) writes one, and correctly: it owns the source
   * anchor, so it carves the charge OUT of the withdrawal and the two rows
   * still sum to the delta the anchor moved by. The queue owns neither the
   * imported row nor the anchor behind it. Its fee is a share of a quantity
   * ALREADY in the ledger — `splitSumMatches` refuses a division that does not
   * sum to the row — so a `kind='fee'` row beside it is the same money twice.
   *
   * The pair below is the measurement, not the argument. Identical holding,
   * identical anchor, one extra row. `sumQuantityForHoldingUntil` filters on
   * `source = 'reconciliation-opening'` and on nothing else, so no kind is
   * exempt and `fee` is not special here.
   */
  test('a fee row beside a full-amount withdrawal manufactures a phantom opening', async () => {
    const firstTxAt = new Date('2024-02-01T00:00:00Z');
    // The imported ledger as it stands: opened at 10,000, one withdrawal of
    // 4,000 of which 500 was the bank's charge. The anchor agrees.
    const asImported = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '6000' },
      txSumAllTime: '6000',
      firstTxAt,
    });
    const clean = await asImported.service.reconcileHolding('h1');
    expect(clean?.hasOpening).toBe(false);
    expect(clean?.computedOpening.toString()).toBe('0');

    // The same ledger with a -500 `kind='fee'` row added beside the untouched
    // -4,000 withdrawal, which is what "a fee portion writes a real fee row"
    // means when the withdrawal cannot be restated.
    const withFeeRow = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '6000' },
      txSumAllTime: '5500',
      firstTxAt,
    });
    const damaged = await withFeeRow.service.reconcileHolding('h1');
    expect(damaged?.hasOpening).toBe(true);
    // 500 of holdings this account never had, dated before its history begins,
    // on the very holding the reader was trying to describe accurately.
    expect(damaged?.computedOpening.toString()).toBe('500');
    expect(withFeeRow.capturedTxs).toHaveLength(0);
    expect(damaged?.openingQuantity.toString()).toBe('500');
  });

  test('a visible holding is still reconciled — the widen did not narrow anything', async () => {
    const { service } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' },
      txSumAllTime: '4',
      firstTxAt: new Date('2024-03-15T12:00:00Z'),
    });

    const results = await service.reconcileUser('u1');

    expect(results).toHaveLength(1);
    expect(results[0]?.hasOpening).toBe(true);
  });
});

/**
 * SC-900 — a settled fact must not render as an open question.
 *
 * A holding whose ledger comes from a bounded source leaves money that moved
 * before the bound with no transaction to record it. The arithmetic is
 * identical to a genuine reconciliation failure and the sentence used to be
 * identical too, so every audit that met the second case re-opened the first.
 * It was re-derived four times over one account before it was written down.
 *
 * Every figure and date below is invented. The production numbers this was
 * found on stay on the board.
 */
describe('OpeningBalanceReconciliationService — a bounded source is not an unexplained gap', () => {
  // A window a saved report query might name. Nothing here is derived from
  // any real account; the dates only have to be ordered.
  const STATEMENT_FROM = new Date('2024-03-01T00:00:00Z');
  const LATER_STATEMENT_FROM = new Date('2024-09-01T00:00:00Z');
  // Earlier than the window on purpose: a statement covering a range can
  // REPORT a row dated before that range (an accrued fee, a corrected
  // settlement), which is exactly why the boundary cannot be derived from the
  // ledger's own earliest row.
  const FIRST_TX_AT = new Date('2024-01-15T00:00:00Z');

  // The shape that reaches this branch: the transactions sum to more than the
  // holding actually holds, so `balance - sum(txs)` is negative — a "you held
  // minus a hundred before your history begins" that cannot be a fact, and is
  // recorded as missing inflows instead (SC-199).
  function missingInflows(historyStartsAt?: Date) {
    return makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '40' },
      txSumAllTime: '140',
      firstTxAt: FIRST_TX_AT,
      ...(historyStartsAt ? { historyStartsAt } : {}),
    });
  }

  test('with a stated window the shortfall is categorised as an opening position', async () => {
    const { service, capturedReconciliations } = missingInflows(STATEMENT_FROM);
    const r = await service.reconcileHolding('h1');

    expect(r?.residueCause).toBe('before-available-history');
    expect(r?.historyStartsAt).toEqual(STATEMENT_FROM);
    expect(capturedReconciliations[0]?.reconciliationNotes).toContain(
      'predates the earliest available statement'
    );
  });

  /**
   * THE CONTROL, and it has to be able to come back red on its own. Without a
   * stated window nothing is known about reach, so the honest answer is the
   * one that was always there. A change that reached the new category from
   * `has_complete_tx_history` — false by default, and false for reasons that
   * say nothing about reach — would relabel every unexplained residue in the
   * product and pass every other test in this block.
   */
  test('with NO stated window it stays unexplained, in the words it always had', async () => {
    const { service, capturedReconciliations } = missingInflows();
    const r = await service.reconcileHolding('h1');

    expect(r?.residueCause).toBe('unexplained');
    expect(r?.historyStartsAt).toBeNull();
    const note = capturedReconciliations[0]?.reconciliationNotes ?? '';
    expect(note).toContain('Missing inflows');
    expect(note).not.toContain('predates the earliest available statement');
  });

  /**
   * CONSTRAINT 1, and the whole reason the boundary is a stored value rather
   * than a literal. The window slides — it is a date range somebody picked in
   * their broker's report editor, and re-picking it moves the boundary. A
   * hardcoded date would go on printing the old one, which is a false
   * explanation over a real gap and strictly worse than the honest
   * "unexplained" it replaced.
   *
   * Two runs, one variable: the same holding, the same ledger, the same
   * shortfall, a different stated window.
   */
  test('the boundary follows the window: a later statement moves the date it names', async () => {
    const early = missingInflows(STATEMENT_FROM);
    await early.service.reconcileHolding('h1');
    const earlyNote = early.capturedReconciliations[0]?.reconciliationNotes ?? '';

    const late = missingInflows(LATER_STATEMENT_FROM);
    const lateResult = await late.service.reconcileHolding('h1');
    const lateNote = late.capturedReconciliations[0]?.reconciliationNotes ?? '';

    expect(earlyNote).toContain(STATEMENT_FROM.toISOString());
    expect(lateNote).toContain(LATER_STATEMENT_FROM.toISOString());
    expect(lateNote).not.toContain(STATEMENT_FROM.toISOString());
    expect(lateResult?.historyStartsAt).toEqual(LATER_STATEMENT_FROM);
  });

  /**
   * The date named is the SOURCE'S window, not `openingAt`.
   *
   * `openingAt` sits one millisecond before this holding's earliest evidence,
   * and the fixture puts that six weeks BEFORE the window the statement covers
   * — the real shape, because a statement can report a row dated before its
   * own range. Naming `openingAt` would claim a wider window than the one that
   * exists and explain away the weeks between the two dates, which nothing
   * fetched.
   */
  test('it names the window, not the holding earliest evidence', async () => {
    const { service, capturedReconciliations } = missingInflows(STATEMENT_FROM);
    await service.reconcileHolding('h1');
    const note = capturedReconciliations[0]?.reconciliationNotes ?? '';

    expect(note).toContain(STATEMENT_FROM.toISOString());
    expect(note).not.toContain(new Date(FIRST_TX_AT.getTime() - 1).toISOString());
  });

  /**
   * IT IS A CAUSE, NOT A DISCOUNT. Naming the boundary must change no
   * arithmetic and must not net the residue away — a figure reconciling to
   * zero is exactly what would stop anyone noticing the day the window
   * genuinely breaks.
   */
  test('the amount survives being explained', async () => {
    const named = missingInflows(STATEMENT_FROM);
    const bare = missingInflows();
    const withWindow = await named.service.reconcileHolding('h1');
    const without = await bare.service.reconcileHolding('h1');

    expect(withWindow?.unexplainedResidual.toString()).toBe(
      without?.unexplainedResidual.toString()
    );
    expect(withWindow?.computedOpening.toString()).toBe('-100');
    expect(withWindow?.hasOpening).toBe(false);
    // Still on the coverage row with the sign the data-quality UI keys on.
    expect(named.capturedReconciliations[0]?.openingBalanceQuantity).toBe('-100');
    expect(named.capturedReconciliations[0]?.reconciliationNotes).toContain('100');
  });

  /**
   * CONSTRAINT 2 — per holding, and derived rather than declared.
   *
   * A stated window does NOT reach a residue the reconciler has positive
   * evidence about. `arrived-later` means an observation says the ledger
   * explained the balance as of the holding's start, so whatever is missing
   * arrived AFTER the window rather than before it, and the boundary cannot
   * account for it. Two currencies on one bounded statement land on the two
   * different branches for exactly this reason, which is why the split falls
   * out of the evidence instead of needing a flag.
   */
  test('a residue that demonstrably arrived LATER is never explained by the window', async () => {
    const observedAt = new Date('2024-06-01T00:00:00Z');
    const { service, capturedReconciliations } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '30' },
      txSumAllTime: '10',
      firstTxAt: FIRST_TX_AT,
      // The balance observed at the opening moment is zero, so the ledger
      // already explained the holding then and the 20 arrived afterwards.
      observations: [{ observedAt, balance: '10' }],
      txsBeforeFirstObs: [{ occurredAt: new Date('2024-02-01T00:00:00Z'), quantity: '10' }],
      historyStartsAt: STATEMENT_FROM,
    });
    const r = await service.reconcileHolding('h1');

    expect(r?.residueCause).toBe('unexplained');
    expect(r?.unexplainedResidual.toString()).toBe('20');
    // SC-951: and it reaches the coverage row as a NUMBER, not only as a
    // clause inside the English note beside it.
    expect(capturedReconciliations[0]?.unexplainedResidual).toBe('20');
    expect(capturedReconciliations[0]?.reconciliationNotes).not.toContain(
      'predates the earliest available statement'
    );
  });

  test('a holding whose ledger closes has no residue to categorise', async () => {
    const { service } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' },
      txSumAllTime: '10',
      firstTxAt: FIRST_TX_AT,
      historyStartsAt: STATEMENT_FROM,
    });
    const r = await service.reconcileHolding('h1');
    expect(r?.residueCause).toBe('none');
  });

  /**
   * `projectHolding` is what a repair script shows an operator before the
   * write happens, so it has to carry the same category the write will use —
   * a preview that could not show the boundary would put the operator back on
   * the original evidence, which is the repetition this ticket is about.
   */
  test('the projection carries the same category as the write', async () => {
    const { service } = missingInflows(STATEMENT_FROM);
    const projection = await service.projectHolding('h1');
    expect(projection?.action).toBe('missing-inflows');
    expect(projection?.residueCause).toBe('before-available-history');
    expect(projection?.historyStartsAt).toEqual(STATEMENT_FROM);
  });
});

/**
 * SC-951 — the residue reaches the coverage row as a figure, on the two
 * branches that compute one and on neither of the two that do not.
 *
 * Before this the amount existed nowhere as a number: `arrived-later` writes
 * no transaction and the literal `'0'` opening, and `opening` buries it in a
 * transaction's `source_metadata`. The only trace either left was a clause
 * inside an English sentence, which one reader reads and only on the branch
 * this column is not about.
 *
 * Each test below names the branch it is on, because the whole claim is that
 * the four are written DIFFERENTLY — a suite that only checked the two
 * populated ones would pass over a writer that populated all four.
 */
describe('OpeningBalanceReconciliationService — the residue is persisted as a figure', () => {
  const FIRST_TX_AT = new Date('2024-01-15T00:00:00Z');

  test('arrived-later writes the residue beside the zero opening', async () => {
    const { service, capturedReconciliations } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '30' },
      txSumAllTime: '10',
      firstTxAt: FIRST_TX_AT,
      observations: [{ observedAt: new Date('2024-06-01T00:00:00Z'), balance: '10' }],
      txsBeforeFirstObs: [{ occurredAt: new Date('2024-02-01T00:00:00Z'), quantity: '10' }],
    });
    const r = await service.reconcileHolding('h1');

    expect(r?.hasOpening).toBe(false);
    expect(capturedReconciliations[0]?.openingBalanceQuantity).toBe('0');
    expect(capturedReconciliations[0]?.unexplainedResidual).toBe('20');
  });

  test('opening writes the residue beside the positive opening', async () => {
    const { service, capturedReconciliations } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '30' },
      txSumAllTime: '10',
      firstTxAt: FIRST_TX_AT,
      // A pre-history position of 5 as well, so this lands on `opening`
      // rather than `arrived-later`: the branch differs only in whether one
      // existed, and the residue is the same event either way.
      observations: [{ observedAt: new Date('2024-06-01T00:00:00Z'), balance: '15' }],
      txsBeforeFirstObs: [{ occurredAt: new Date('2024-02-01T00:00:00Z'), quantity: '10' }],
    });
    const r = await service.reconcileHolding('h1');

    expect(r?.hasOpening).toBe(true);
    expect(capturedReconciliations[0]?.openingBalanceQuantity).toBe('5');
    expect(capturedReconciliations[0]?.unexplainedResidual).toBe('15');
  });

  /**
   * The one that would be wrong to write. `missing-inflows` HAS a residual and
   * it is NEGATIVE — it is the shortfall `openingBalanceQuantity` already
   * carries, and the two surfaces that exist today read it there. Writing it
   * into this column too would put the same money in two places and invite a
   * reader to add them.
   */
  test('missing-inflows leaves the column null, because its residual is the shortfall beside it', async () => {
    const { service, capturedReconciliations } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' },
      txSumAllTime: '110',
      firstTxAt: FIRST_TX_AT,
    });
    const r = await service.reconcileHolding('h1');

    // The control: there IS a residual here, so the null below is a decision
    // rather than an absence.
    expect(r?.unexplainedResidual.toString()).toBe('-100');
    expect(capturedReconciliations[0]?.openingBalanceQuantity).toBe('-100');
    expect(capturedReconciliations[0]?.unexplainedResidual).toBeNull();
  });

  test('a ledger that closes writes null, and clears whatever a prior run left', async () => {
    const { service, capturedReconciliations } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' },
      txSumAllTime: '10',
      firstTxAt: FIRST_TX_AT,
    });
    await service.reconcileHolding('h1');

    expect(capturedReconciliations[0]?.openingBalanceQuantity).toBeNull();
    expect(capturedReconciliations[0]?.unexplainedResidual).toBeNull();
  });
});

// SC-1607: a rebuild sized from the change must reach the day a REMOVED
// opening sat on, or the days between it and the edit keep the old opening.
describe('OpeningBalanceReconciliationService — a removed opening is a change (SC-1607)', () => {
  const PRIOR = new Date('2023-03-01T00:00:00Z');
  const cases = [
    { name: 'the ledger now closes', txSumAllTime: '10', balance: '10' },
    { name: 'the gap is now a missing inflow', txSumAllTime: '12', balance: '5' },
  ];
  for (const c of cases) {
    test(`deleting a prior opening reports its date: ${c.name}`, async () => {
      const { service } = makeService({
        holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: c.balance },
        txSumAllTime: c.txSumAllTime,
        firstTxAt: new Date('2024-01-01T00:00:00Z'),
        priorOpeningAt: PRIOR,
      });
      const r = await service.reconcileHolding('h1');
      expect(r?.openingChangedAt).toEqual(PRIOR);
    });
  }

  test('control: with no prior opening, nothing changed', async () => {
    const { service } = makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '10' },
      txSumAllTime: '10',
      firstTxAt: new Date('2024-01-01T00:00:00Z'),
    });
    const r = await service.reconcileHolding('h1');
    expect(r?.openingChangedAt ?? null).toBeNull();
  });
});

// SC-1640. The opening model is an asset's: a negative opening reads as
// missing inflows, and the holding as incomplete history. What a loan owes is
// negative by design, so the reconciler leaves it alone.
describe('a holding that owes', () => {
  const FIRST_TX_AT = new Date('2026-03-01T00:00:00Z');
  const owing = (owes: boolean) =>
    makeService({
      holding: { id: 'h1', userId: 'u1', accountId: 'a1', tokenId: 't1', balance: '-480000' },
      txSumAllTime: '-200',
      firstTxAt: FIRST_TX_AT,
      owes,
    });

  test('is not reconciled, so it never reads as missing inflows', async () => {
    const { service, capturedReconciliations } = owing(true);
    expect(await service.projectHolding('h1')).toBeNull();
    expect(await service.reconcileHolding('h1')).toBeNull();
    expect(capturedReconciliations).toHaveLength(0);
  });

  // The control: the same figures on an asset are the SC-199 case.
  test('the same figures on an asset still read as missing inflows', async () => {
    const { service } = owing(false);
    expect((await service.projectHolding('h1'))?.action).toBe('missing-inflows');
  });
});
