import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import {
  followedWrite,
  HoldingsSyncHelper,
  TransactionImportCoordinator,
} from '@scani/domain/services';
import { RollupPortfolioValueDailyUseCase } from '@scani/domain/use-cases';
import { PORTFOLIO_HISTORY_LOOKBACK_DAYS } from '@scani/jobs';
import type { TransactionEvent } from '@scani/providers/core/types';
import { eq } from 'drizzle-orm';
import { Container } from 'typedi';
import {
  makeToken,
  seedReading,
} from '../../../../../packages/business/domain/test/helpers/factories-extra';
import { afterLedgerRows } from '../../src/lib/after-ledger-rows';
import {
  ago,
  dailyPrices,
  expectSameAsWhole,
  type Holding,
  historyTests,
  jobs,
  type Kind,
  pending,
  portfolio,
  rebuild,
  rows,
  seeded,
  wholeJob,
} from './history-window';

historyTests();

describe('a late row on an older holding also moves the days before it', () => {
  type Portfolio = Awaited<ReturnType<typeof portfolio>>;
  type Token = Portfolio['share'];
  const usd = (quantity: string) => ({
    tokenIdentity: { symbol: 'USD', name: 'US Dollar' },
    quantity,
    tokenType: 'fiat',
  });
  const of = (token: Token, quantity: string) => ({
    tokenIdentity: { symbol: token.symbol, name: token.name },
    quantity,
  });
  const event = (
    kind: TransactionEvent['kind'],
    primary: TransactionEvent['primary'],
    daysAgo: number,
    more: Partial<TransactionEvent> = {}
  ): TransactionEvent => ({
    externalId: randomUUID(),
    occurredAt: ago(daysAgo),
    kind,
    primary,
    ...more,
  });
  /** A purchase paid from the account's dollars, as a broker reports it. */
  const bought = (token: Token, quantity: string, paid: string, daysAgo: number) =>
    event('buy', of(token, quantity), daysAgo, { counter: usd(`-${paid}`) });

  /** What an earlier import records of each holding it wrote rows on. */
  const recorded = (...on: Holding[]) =>
    getDb()
      .insert(schema.holdingCoverage)
      .values(on.map((h) => ({ holdingId: h.id, hasCompleteTxHistory: false })));

  const fetchedOf = (p: Portfolio, events: TransactionEvent[]) => ({
    userId: p.userId,
    accountId: p.first.accountId,
    source: 'ibkr-api',
    since: ago(60),
    routerResult: {
      events,
      fetchedAt: new Date(),
      horizonMs: undefined,
      warnings: [],
      warningDetails: [],
      hasCompleteTxHistory: false,
      historyRetractions: [],
      historyStartsAt: null,
    },
  });

  /** These rows as a sync stores them in the account, and the days it asks to rebuild. */
  const arrive = async (
    p: Portfolio,
    events: TransactionEvent[],
    readBy: 'import' | 'balance-sync' = 'balance-sync'
  ): Promise<number | undefined> => {
    const ledger = Container.get(TransactionImportCoordinator);
    const fetched = fetchedOf(p, events);
    const result = await ledger.finish(fetched, await ledger.write(fetched));
    await afterLedgerRows(fetched, result, readBy);
    return pending()[0]?.data.lookbackDays;
  };

  for (const readBy of ['balance-sync', 'import'] as const) {
    test(`before its first reading, by ${readBy}`, async () => {
      const p = await portfolio();
      await p.read(p.first, '110', 2);
      await recorded(p.first);
      await rebuild(wholeJob(p.userId));

      // Counted back from the reading, across the new row, to day 60.
      await arrive(p, [event('buy', of(p.share, '10'), 20)], readBy);
      await expectSameAsWhole(p.userId);
    });
  }

  test('control: after a reading, no day before the row is asked for', async () => {
    const p = await portfolio();
    await p.read(p.first, '100', 30);
    await p.read(p.first, '110', 2);
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    await arrive(p, [event('buy', of(p.share, '10'), 20)]);
    // 20 days and the week every written row gets.
    expect((await expectSameAsWhole(p.userId)).narrow).toBeLessThanOrEqual(28);
  });

  test('control: with no reading at all, no day before the row is asked for', async () => {
    const p = await portfolio();
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    await arrive(p, [event('buy', of(p.share, '10'), 20)]);
    expect((await expectSameAsWhole(p.userId)).narrow).toBeLessThanOrEqual(28);
  });

  test('the cash an older holding paid for a late trade of a new one', async () => {
    const p = await portfolio();
    const cash = await p.holding('feed', 40, p.usdId, p.first.accountId);
    await p.move(cash, 'deposit', '5000', 40);
    await p.read(cash, '4700', 1);
    await recorded(p.first, cash);
    await rebuild(wholeJob(p.userId));
    const fresh = await makeToken(getDb());
    rows.tokens.push(fresh.id);
    await dailyPrices(fresh.id, p.usdId, 71, (days) => 90 - days);
    expect(await arrive(p, [bought(fresh, '1', '100', 3)])).toBe(PORTFOLIO_HISTORY_LOOKBACK_DAYS);
    for (let job = pending()[0]; job; job = pending()[0]) await rebuild(job);
    jobs.clear();

    await arrive(p, [bought(fresh, '2', '200', 5)]);
    await expectSameAsWhole(p.userId);
  });

  test('the first row a feed writes on a holding whose history nothing recorded', async () => {
    const p = await portfolio();
    await p.read(p.first, '100', 30);
    await rebuild(wholeJob(p.userId));

    // From now on the history is known to be incomplete, on every day.
    await arrive(p, [event('buy', of(p.share, '10'), 5)]);
    await expectSameAsWhole(p.userId);
  });

  test("a feed's first row on a holding kept by hand", async () => {
    const p = await portfolio('snapshot');
    await p.move(p.first, 'buy', '20', 30);
    await p.read(p.first, '120', 10);
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    // By hand the days before the reading are held flat; a feed's are counted back.
    await arrive(p, [event('buy', of(p.share, '5'), 3)]);
    await expectSameAsWhole(p.userId);
  });

  /** A hand-kept holding in another account, and the rule that books payments "to savings" there. */
  const savings = async (p: Portfolio) => {
    const kept = await p.holding('snapshot', 50);
    const [input] = await getDb()
      .insert(schema.feedInputs)
      .values({ userId: p.userId, accountId: p.first.accountId, source: 'ibkr-api' })
      .returning();
    await getDb()
      .insert(schema.feedMatchRules)
      .values({
        userId: p.userId,
        inputId: input?.id as string,
        matchField: 'description',
        pattern: 'to savings',
        destinationAccountId: kept.accountId,
        createdBy: 'person',
      });
    return kept;
  };
  const saved = (p: Portfolio, quantity: string, daysAgo: number) =>
    event('withdraw', of(p.share, `-${quantity}`), daysAgo, { description: 'To savings' });
  /** The days rebuilt for one payment to savings, once it is shown that they are enough. */
  const daysForSaved = async (p: Portfolio, kept: Holding, daysAgo: number) => {
    jobs.clear();
    await arrive(p, [saved(p, '5', daysAgo)]);
    const legs = await getDb()
      .select({ at: schema.holdingTransactions.occurredAt })
      .from(schema.holdingTransactions)
      .where(eq(schema.holdingTransactions.holdingId, kept.id));
    expect(legs.map((leg) => leg.at.getTime())).toContain(ago(daysAgo).getTime());
    return (await expectSameAsWhole(p.userId)).narrow;
  };

  test("a rule's transfers into a holding kept by hand ask from their own dates", async () => {
    const p = await portfolio();
    const kept = await savings(p);
    await p.read(kept, '100', 40);
    await recorded(p.first, kept);
    await rebuild(wholeJob(p.userId));

    // Each writes a balance copy of today beside its row, which moves no day before the row.
    expect(await daysForSaved(p, kept, 20)).toBeLessThanOrEqual(28);
    expect(await daysForSaved(p, kept, 10)).toBeLessThanOrEqual(18);
  });

  test("a rule's transfer dated before the correction of a typed value", async () => {
    const p = await portfolio();
    const kept = await savings(p);
    await p.read(kept, '100', 40);
    const more = { balance: '120', at: ago(5), cause: 'correction' } as const;
    await seedReading(getDb(), { userId: p.userId, holdingId: kept.id, ...more });
    await recorded(p.first, kept);
    await rebuild(wholeJob(p.userId));

    // The correction holds from day 40, counted back across the new row; a later row it does not reach.
    expect(await daysForSaved(p, kept, 20)).toBeGreaterThan(40);
    expect(await daysForSaved(p, kept, 3)).toBeLessThanOrEqual(11);
  });

  for (const [state, known, typed] of [
    ['whose history nothing recorded', false, true],
    ['with no typed value', true, false],
  ] as const) {
    test(`a rule's first transfer into a hand-kept holding ${state}, then a second`, async () => {
      const p = await portfolio();
      const kept = await savings(p);
      await p.move(kept, 'buy', '30', 45);
      if (typed) await p.read(kept, '100', 40);
      await recorded(p.first, ...(known ? [kept] : []));
      await rebuild(wholeJob(p.userId));

      expect(await daysForSaved(p, kept, 20)).toBeGreaterThan(40);
      if (typed) expect(await daysForSaved(p, kept, 10)).toBeLessThanOrEqual(18);
      else await daysForSaved(p, kept, 10);
    });
  }

  /** A portfolio of holdings by hand and from feeds, with rows, transfers and readings. */
  const randomPortfolio = async (random: () => number) => {
    const int = (from: number, to: number) => from + Math.floor(random() * (to - from + 1));
    const pick = <T>(from: readonly T[]) => from[int(0, from.length - 1)] as T;
    const either = ['feed', 'snapshot'] as const;
    const mostlyFeed = ['feed', 'feed', 'snapshot'] as const;
    const p = await portfolio(pick(mostlyFeed));
    if (random() < 0.3) {
      await getDb()
        .update(schema.users)
        .set({ costBasisMethod: 'uk_section_104' })
        .where(eq(schema.users.id, p.userId));
    }
    const other = await makeToken(getDb());
    rows.tokens.push(other.id);
    await dailyPrices(other.id, p.usdId, 71, (days) => 50 + (days % 7));

    const account = p.first.accountId;
    const made = new Map([[p.first.id, 60]]);
    const held = [p.first];
    const add = async (kind: Kind, daysAgo: number, tokenId?: string, inAccount?: string) => {
      const added = await p.holding(kind, daysAgo, tokenId, inAccount);
      made.set(added.id, daysAgo);
      held.push(added);
      return added;
    };
    const cash = await add(pick(mostlyFeed), 50, p.usdId, account);
    await add(pick(either), 35, other.id, account);
    await add(pick(either), 45);
    const on = (h: Holding, daysAgo: number) =>
      Math.min(Math.max(1, daysAgo), made.get(h.id) as number);

    await p.move(cash, 'deposit', '5000', 50);
    for (let i = 0; i < int(3, 9); i++) {
      const from = pick(held);
      const day = int(1, made.get(from.id) as number);
      const what = random();
      if (what < 0.25) {
        const transferGroupId = randomUUID();
        await p.move(from, 'withdraw', `-${int(1, 20)}`, day, { transferGroupId });
        const but = held.filter((h) => h.id !== from.id);
        const likely = but.filter((h) => h.tokenId === from.tokenId || random() < 0.3);
        const to = pick([...likely, ...but.slice(0, 1)]);
        const arrival = `${int(1, 20)}`;
        await p.move(to, 'deposit', arrival, on(to, day - int(0, 6)), { transferGroupId });
      } else if (what < 0.75) {
        const kind = pick(['buy', 'reward', 'deposit', 'correction']);
        await p.move(from, kind, `${int(1, 30)}`, day);
      } else {
        await p.move(from, 'sell', `-${int(1, 20)}`, day);
      }
    }
    for (const h of held) {
      const days = new Set(
        Array.from({ length: int(0, 3) }, () => int(1, made.get(h.id) as number))
      );
      for (const day of days) {
        await p.read(h, String(int(random() < 0.15 ? -20 : 0, 200)), day);
      }
    }
    for (const h of held) if (random() < 0.85) await recorded(h);
    await rebuild(wholeJob(p.userId));
    return { p, other, int, pick };
  };

  // Of 60 seeds tried, 31 left days wrong before; these are some of them.
  for (const seed of [1, 5, 11, 14, 28, 33, 45, 58]) {
    test(`random portfolio, seed ${seed}`, async () => {
      const random = seeded(seed + 5000);
      const { p, other, int, pick } = await randomPortfolio(random);
      const late = Array.from({ length: int(1, 3) }, () => {
        const day = int(1, 30);
        const what = random();
        const token = pick([p.share, other]);
        if (what < 0.4) return bought(token, `${int(1, 9)}`, `${int(10, 400)}`, day);
        if (what < 0.5) return event('deposit', usd(`${int(1, 90)}`), day);
        if (what < 0.6) return event('withdraw', usd(`-${int(1, 90)}`), day);
        return event('buy', of(token, `${int(1, 9)}`), day);
      });
      await arrive(p, late);
      await expectSameAsWhole(p.userId);
    });
  }

  /** One hourly sync: the rows of the ledger and the balances read before it, in one transaction. */
  const synced = async (
    p: Portfolio,
    balances: ReadonlyArray<readonly [Token | { symbol: string; name: string }, string]>,
    events: TransactionEvent[] = []
  ): Promise<number | undefined> => {
    const ledger = Container.get(TransactionImportCoordinator);
    const fetched = fetchedOf(p, events);
    const at = new Date();
    const { ingested, balance } = await getDb().transaction(async (tx) => ({
      ingested: events.length > 0 ? await ledger.write(fetched, tx) : null,
      balance: await Container.get(HoldingsSyncHelper).processSnapshotsForAccount({
        userId: p.userId,
        accountId: p.first.accountId,
        inputSource: 'provider:test',
        snapshots: balances.map(([token, amount]) => ({
          externalId: token.symbol,
          balance: amount,
          capturedAt: at,
          tokenType: token.symbol === 'USD' ? 'fiat' : 'crypto',
          tokenIdentity: { symbol: token.symbol, name: token.name },
        })),
        exits: [],
        fetchedAt: at,
        typeCodes: new Set(['crypto', 'fiat']),
        holdingMatch: 'token-id',
        staleStrategy: 'preserve',
        sourceTag: 'sync_exchange_balances',
        respectHiddenForCounts: false,
        unchangedCheckpoint: 'skip',
        updateOnly: false,
        arrival: 'auto_discovered',
        tx,
      }),
    }));
    const write = followedWrite(ingested && (await ledger.finish(fetched, ingested)), {
      source: 'sync_exchange_balances',
      historyMovedFrom: balance.historyMovedFrom?.toISOString() ?? null,
    });
    if (write) await afterLedgerRows({ ...fetched, source: write.source }, write, 'balance-sync');
    return pending()[0]?.data.lookbackDays;
  };
  const DOLLARS = { symbol: 'USD', name: 'US Dollar' };

  const openedToday = async (userId: string): Promise<Set<string>> => {
    const held = await getDb()
      .select({ id: schema.holdings.id, createdAt: schema.holdings.createdAt })
      .from(schema.holdings)
      .where(eq(schema.holdings.userId, userId));
    return new Set(held.filter((h) => h.createdAt > ago(1)).map((h) => h.id));
  };
  /** Today moves with every balance, and no sync asks for it: the nightly rollup stores it. */
  const rollUpToday = (userId: string) =>
    Container.get(RollupPortfolioValueDailyUseCase).execute({ userId, lookbackDays: 1 });

  test('the first balance a provider reports for a holding, with no row', async () => {
    const p = await portfolio();
    await p.move(p.first, 'buy', '20', 30);
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    // 120 by its rows: every day is counted back from 130 now.
    await synced(p, [[p.share, '130']]);
    await expectSameAsWhole(p.userId);

    // The next one holds from today on, as every hourly change does.
    jobs.clear();
    expect(await synced(p, [[p.share, '131']])).toBeUndefined();
  });

  test('a balance reported beside a holding kept by hand opens another and moves no earlier day', async () => {
    const p = await portfolio('snapshot');
    await p.read(p.first, '120', 10);
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    expect(await synced(p, [[p.share, '130']])).toBeUndefined();
    const opened = await openedToday(p.userId);
    expect(opened.size).toBe(1);
    await rollUpToday(p.userId);
    await expectSameAsWhole(p.userId, undefined, opened);
  });

  test('a late row in one sync with the first reported balance, as one request', async () => {
    const p = await portfolio();
    await recorded(p.first);
    await rebuild(wholeJob(p.userId));

    await synced(p, [[p.share, '130']], [event('buy', of(p.share, '10'), 20)]);
    expect(jobs.size).toBe(1);
    await expectSameAsWhole(p.userId);

    // After a reported balance a row moves no day before it, with a balance beside it or not.
    jobs.clear();
    const after = event('buy', of(p.share, '2'), 0, { occurredAt: new Date() });
    expect(await synced(p, [[p.share, '132']], [after])).toBeLessThanOrEqual(9);
  });

  test('a balance edited by hand, dated before the imported row that replaces it', async () => {
    const p = await portfolio();
    await recorded(p.first);
    await p.move(p.first, 'deposit', '10', 40, {
      source: 'user-balance-edit',
      sourceMetadata: { cause: 'flow', editedAt: ago(20).toISOString() },
    });
    await rebuild(wholeJob(p.userId));

    await arrive(p, [event('deposit', of(p.share, '10'), 21)]);
    await expectSameAsWhole(p.userId);
  });

  for (const seed of [3, 5, 8, 12, 16, 22, 25, 33]) {
    test(`balances and late rows of one sync, random portfolio, seed ${seed}`, async () => {
      const random = seeded(seed + 7000);
      const { p, other, int, pick } = await randomPortfolio(random);
      const events = Array.from({ length: int(0, 2) }, () => {
        const token = pick([p.share, other]);
        if (random() < 0.4) return bought(token, `${int(1, 9)}`, `${int(10, 400)}`, int(1, 30));
        return event('buy', of(token, `${int(1, 9)}`), int(1, 30));
      });
      const tokens = [p.share, other, DOLLARS].filter(() => random() < 0.6);
      await synced(
        p,
        tokens.map((token) => [token, String(int(1, 300))] as const),
        events
      );
      await rollUpToday(p.userId);
      await expectSameAsWhole(p.userId, undefined, await openedToday(p.userId));
    });
  }
});
