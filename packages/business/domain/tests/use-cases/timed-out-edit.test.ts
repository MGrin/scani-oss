/**
 * An edit that is answered "timed out" is not booked. The caller stops waiting
 * at the limit while the edit may still wait for a holding an import has; if the
 * edit then went through, the person, told it had failed, would enter it again
 * and have it twice.
 *
 * Committed, on two connections, because the wait is between two transactions.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { withTransaction } from '@scani/db/transaction';
import { eq, sql } from 'drizzle-orm';
import { Container } from 'typedi';
import { RecordHoldingMovementUseCase } from '../../src/use-cases/RecordHoldingMovementUseCase';
import { committedRows } from '../../test/helpers/committed-rows';
import { makeInstitution, makeUser } from '../../test/helpers/factories';
import {
  makeAccount,
  makeHolding,
  makeToken,
  seedReading,
} from '../../test/helpers/factories-extra';
import { backendPid, latch, outcomeOf, waitUntilBlocked } from '../../test/helpers/lock-wait';

const created = committedRows();
afterEach(created.drop);

const LIMIT_MS = 1_000;
const TIMED_OUT = `Transaction "edit" timed out after ${LIMIT_MS}ms`;

/** One manual holding of 500. */
async function holdingOf500() {
  return await getDb().transaction(async (tx) => {
    const user = await makeUser(tx);
    const institution = await makeInstitution(tx);
    const token = await makeToken(tx, { symbol: `T${Date.now()}` });
    created.users.push(user.id);
    created.institutions.push(institution.id);
    created.tokens.push(token.id);
    const account = await makeAccount(tx, { userId: user.id, institutionId: institution.id });
    const holding = await makeHolding(tx, {
      userId: user.id,
      accountId: account.id,
      tokenId: token.id,
      balance: '500',
      source: 'manual',
    });
    const at = new Date('2026-08-01T00:00:00.000Z');
    await seedReading(tx, { userId: user.id, holdingId: holding.id, balance: '500', at });
    return { userId: user.id, holdingId: holding.id };
  });
}

type Fixture = Awaited<ReturnType<typeof holdingOf500>>;

/** Adds 10 within the limit, after `before`; `pid` is known once it has begun. */
function add10(fixture: Fixture, before: () => Promise<unknown> = async () => {}) {
  const started: { pid?: number } = {};
  const done = withTransaction(
    async (tx) => {
      started.pid = await backendPid(tx);
      await before();
      await Container.get(RecordHoldingMovementUseCase).execute(
        {
          direction: 'inflow',
          holdingId: fixture.holdingId,
          amount: '10',
          occurredAt: '2026-08-20T09:30:00.000Z',
        },
        fixture.userId,
        tx
      );
    },
    { name: 'edit', timeout: LIMIT_MS }
  );
  return { started, done };
}

/** Whether the backend's transaction has ended, by commit or rollback, within `ms`. */
async function endsWithin(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  do {
    const rows = await getDb().execute(
      sql`SELECT 1 FROM pg_stat_activity WHERE pid = ${pid}::int AND xact_start IS NOT NULL
            AND pid <> pg_backend_pid()`
    );
    if (rows.length === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < until);
  return false;
}

async function balanceOf({ holdingId }: Fixture): Promise<string | undefined> {
  const [row] = await getDb()
    .select({ balance: schema.holdings.balance })
    .from(schema.holdings)
    .where(eq(schema.holdings.id, holdingId));
  return row?.balance;
}

describe('an edit over its time limit', () => {
  test('that waits for a holding an import has is not booked when the import ends, and gives up its wait', async () => {
    const fixture = await holdingOf500();
    const held = latch();
    const release = latch();
    let holderPid: number | undefined;
    const holder = getDb().transaction(async (tx) => {
      holderPid = await backendPid(tx);
      await tx.execute(
        sql`SELECT 1 FROM holdings WHERE id = ${fixture.holdingId}::uuid FOR NO KEY UPDATE`
      );
      held.open();
      await release.passed;
    });
    let blocked = false;
    let gaveUp = false;
    let answer: PromiseSettledResult<unknown> | undefined;
    let pid: number | undefined;
    try {
      await Promise.race([held.passed, holder]);
      const edit = add10(fixture);
      edit.done.catch(() => {});
      blocked = await waitUntilBlocked(
        { pid: () => edit.started.pid, settled: edit.done },
        holderPid!
      );
      [answer] = await Promise.allSettled([edit.done]);
      pid = edit.started.pid;
      gaveUp = await endsWithin(pid!, 2_000);
    } finally {
      release.open();
    }
    await holder;
    await endsWithin(pid!, 10_000);

    expect({
      blocked,
      answer: outcomeOf(answer!),
      gaveUp,
      balance: await balanceOf(fixture),
    }).toEqual({ blocked: true, answer: TIMED_OUT, gaveUp: true, balance: '500' });
  });

  test('that is slow and waits for no lock is not booked either', async () => {
    const fixture = await holdingOf500();
    const resume = latch();
    const edit = add10(fixture, () => resume.passed);
    const [answer] = await Promise.allSettled([edit.done]);
    resume.open();
    await endsWithin(edit.started.pid!, 10_000);

    expect({ answer: outcomeOf(answer!), balance: await balanceOf(fixture) }).toEqual({
      answer: TIMED_OUT,
      balance: '500',
    });
  });

  test('within the limit it is booked once', async () => {
    const fixture = await holdingOf500();
    await add10(fixture).done;
    expect(await balanceOf(fixture)).toBe('510');
  });
});
