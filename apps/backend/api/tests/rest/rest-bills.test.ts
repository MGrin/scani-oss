/**
 * `GET /api/v1/bills` and the scope that reads it. A bills token reads its
 * owner's bills and nothing else, on both transports; a token made before the
 * scope existed is refused bills and keeps everything it had.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { db } from '@scani/db/connection';
import * as schema from '@scani/db/schema';
import { restoreContainerAfterAll } from '@scani/domain/test-helpers';
import { eq } from 'drizzle-orm';
import { Container } from 'typedi';
import { ALL_TOOLS } from '../../src/agent-access/pipeline';
import { OAuthAccessTokenVerifier } from '../../src/auth/oauth-connector';
import { PersonalAccessTokenService } from '../../src/auth/personal-access-tokens';
import { createMcpDeps, handleMcpRequest } from '../../src/mcp/server';
import { REST_ROUTES } from '../../src/rest/routes';
import {
  removeBills,
  removeTenants,
  seedBaseCurrency,
  seedBill,
  seedTenant,
  type Tenant,
  WRITE_CASES,
} from '../helpers/agent-tenant';
import { roomyHeavyLimiter } from '../helpers/limiters';
import { rest } from '../helpers/rest-client';

restoreContainerAfterAll();

let alice: Tenant;
let bob: Tenant;
let aliceBills: string;
let bobBills: string;
const seeded: Record<string, { id: string; paymentId: string; payee: string }> = {};

beforeAll(async () => {
  await seedBaseCurrency();
  alice = await seedTenant('alice');
  bob = await seedTenant('bob');
  const tokens = new PersonalAccessTokenService();
  aliceBills = (await tokens.create(alice.userId, 'home', { billsOnly: true })).token;
  bobBills = (await tokens.create(bob.userId, 'home', { billsOnly: true })).token;

  seeded.paid = await seedBill(alice, {
    dueDate: '2026-01-05',
    status: 'matched',
    expectedAmount: '40.00',
    actualAmount: '42.50',
  });
  seeded.skipped = await seedBill(alice, { dueDate: '2026-01-20', status: 'skipped' });
  seeded.due = await seedBill(alice, { dueDate: '2026-02-05' });
  seeded.endedPaid = await seedBill(
    alice,
    { dueDate: '2026-02-10', status: 'matched', actualAmount: '9.99' },
    { status: 'ended' }
  );
  seeded.pausedDue = await seedBill(alice, { dueDate: '2026-02-11' }, { status: 'paused' });
  seeded.income = await seedBill(alice, { dueDate: '2026-02-12' }, { direction: 'inflow' });
  seeded.bobs = await seedBill(bob, {
    dueDate: '2026-01-05',
    status: 'matched',
    actualAmount: '77.00',
  });
});

afterAll(async () => {
  await removeBills([alice, bob]);
  await removeTenants();
});

const id = (name: string) => seeded[name]?.id as string;
const ids = (body: { bills: { id: string }[] }) => body.bills.map((b) => b.id);

async function mcp(token: string, method: string, params?: Record<string, unknown>) {
  const res = await handleMcpRequest(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    createMcpDeps({
      accessAllowed: async () => true,
      heavyLimiter: roomyHeavyLimiter(),
      limiter: roomyHeavyLimiter(),
    })
  );
  expect(res.status).toBe(200);
  // biome-ignore lint/suspicious/noExplicitAny: a test reads whichever fields its method answers with
  return ((await res.json()) as any).result;
}

const offered = async (token: string): Promise<string[]> =>
  (await mcp(token, 'tools/list')).tools.map((t: { name: string }) => t.name);

describe('GET /api/v1/bills', () => {
  test('lists the bills of its owner by due date, and no income or paused bill', async () => {
    const res = await rest(aliceBills, 'GET', '/bills');
    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([id('paid'), id('skipped'), id('due'), id('endedPaid')]);
    expect(res.body.hasMore).toBe(false);
    expect(res.body.bills[0]).toEqual({
      id: id('paid'),
      payee: seeded.paid?.payee,
      dueDate: '2026-01-05',
      status: 'paid',
      currency: expect.any(String),
      expectedAmount: '40.00',
      paidAmount: '42.50',
    });
    // A bill still to pay shows its payment's estimate and no paid amount.
    expect(res.body.bills[2]).toMatchObject({ status: 'scheduled', expectedAmount: '40.00' });
    expect(res.body.bills[2]).not.toHaveProperty('paidAmount');
  });

  test('filters by status and by an inclusive range of due dates', async () => {
    const get = async (query: string) =>
      ids((await rest(aliceBills, 'GET', `/bills${query}`)).body);
    expect(await get('?status=paid')).toEqual([id('paid'), id('endedPaid')]);
    expect(await get('?status=scheduled')).toEqual([id('due')]);
    expect(await get('?from=2026-01-20&to=2026-02-05')).toEqual([id('skipped'), id('due')]);
    expect(await get('?status=paid&from=2026-02-01')).toEqual([id('endedPaid')]);
  });

  test('pages, and says when there is more', async () => {
    const first = await rest(aliceBills, 'GET', '/bills?limit=3');
    expect(first.body.bills).toHaveLength(3);
    expect(first.body.hasMore).toBe(true);
    const tail = await rest(aliceBills, 'GET', '/bills?limit=3&offset=3');
    expect(ids(tail.body)).toEqual([id('endedPaid')]);
    expect(tail.body.hasMore).toBe(false);
  });

  test('a wrong status, a day that does not exist and an unknown parameter answer 400', async () => {
    for (const query of ['?status=matched', '?from=2026-02-30', '?to=yesterday', '?userId=x']) {
      const res = await rest(aliceBills, 'GET', `/bills${query}`);
      expect({ query, status: res.status, code: res.body.error?.code }).toEqual({
        query,
        status: 400,
        code: 'invalid_input',
      });
    }
  });

  test('a paid bill keeps the payee it was paid to after the payment is edited', async () => {
    const before = await seedBill(bob, { dueDate: '2026-03-01' });
    await db
      .update(schema.paymentOccurrences)
      .set({ status: 'matched', actualAmount: '5.00' })
      .where(eq(schema.paymentOccurrences.id, before.id));
    const other = await seedBill(bob, { dueDate: '2026-04-01' });
    const [now] = await db
      .select({ vendorId: schema.payments.vendorId })
      .from(schema.payments)
      .where(eq(schema.payments.id, other.paymentId));
    await db
      .update(schema.payments)
      .set({ vendorId: now?.vendorId })
      .where(eq(schema.payments.id, before.paymentId));
    const res = await rest(bobBills, 'GET', '/bills?from=2026-03-01&to=2026-03-01');
    expect(res.body.bills).toHaveLength(1);
    expect(res.body.bills[0]).toMatchObject({ payee: before.payee, paidAmount: '5.00' });
  });
});

describe('a bills token reads bills and nothing else', () => {
  test("never another user's bill, on either transport", async () => {
    const mine = JSON.stringify([
      (await rest(aliceBills, 'GET', '/bills')).body,
      await mcp(aliceBills, 'tools/call', { name: 'list_bills', arguments: {} }),
    ]);
    expect(mine).toContain(id('paid'));
    for (const theirs of [id('bobs'), seeded.bobs?.payee as string, '77.00'])
      expect(mine).not.toContain(theirs);
    const his = JSON.stringify((await rest(bobBills, 'GET', '/bills')).body);
    expect(his).toContain(id('bobs'));
    expect(his).not.toContain(id('paid'));
  });

  test('every other read route answers 403', async () => {
    const reads = REST_ROUTES.filter((r) => r.method === 'GET' && r.tool !== 'list_bills');
    expect(reads.length).toBeGreaterThan(10);
    for (const route of reads) {
      const query =
        { get_allocation: '?dimension=account', search_tokens: '?query=W' }[route.tool] ??
        (route.tool === 'get_realized_gains' ? `?holdingId=${alice.holdingId}` : '');
      const res = await rest(aliceBills, 'GET', route.path + query);
      expect({ path: route.path, status: res.status, code: res.body.error?.code }).toEqual({
        path: route.path,
        status: 403,
        code: 'missing_scope',
      });
      expect(JSON.stringify(res.body)).not.toContain(alice.accountId);
    }
  });

  test('over /mcp it is offered one tool, and every other tool is refused', async () => {
    expect(await offered(aliceBills)).toEqual(['list_bills']);
    const calls: [string, Record<string, unknown>][] = [
      ...ALL_TOOLS.filter((t) => t.name !== 'list_bills').map(
        (t): [string, Record<string, unknown>] => [t.name, {}]
      ),
      ...WRITE_CASES.map(([, args]) => args(alice)),
    ];
    for (const [name, args] of calls) {
      const result = await mcp(aliceBills, 'tools/call', { name, arguments: args });
      expect({ name, refused: result.isError, text: result.content[0].text }).toEqual({
        name,
        refused: true,
        text: expect.stringMatching(/^This token (reads bills only|is read-only)/),
      });
    }
  });

  test('a write route answers 403 and changes nothing', async () => {
    const res = await rest(aliceBills, 'POST', '/movements', {
      body: {
        direction: 'inflow',
        holdingId: alice.holdingId,
        amount: '5',
        occurredAt: '2026-10-01T09:00:00Z',
      },
    });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('read_only_token');
    const writes = await db
      .select({ id: schema.agentWrites.id })
      .from(schema.agentWrites)
      .where(eq(schema.agentWrites.userId, alice.userId));
    expect(writes).toEqual([]);
  });
});

describe('a token without the scope keeps what it had and gains no bills', () => {
  test('portfolio tokens, with and without changes, are refused bills on both transports', async () => {
    for (const token of [alice.readToken, alice.writeToken]) {
      const res = await rest(token, 'GET', '/bills');
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('missing_scope');
      expect((await rest(token, 'GET', '/accounts')).status).toBe(200);

      expect(await offered(token)).not.toContain('list_bills');
      const viaMcp = await mcp(token, 'tools/call', { name: 'list_bills', arguments: {} });
      expect(viaMcp.isError).toBe(true);
      expect(JSON.stringify(viaMcp)).not.toContain(id('paid'));
    }
  });

  test('they are offered every tool but bills: the write token all, the read token the reads', async () => {
    const others = ALL_TOOLS.filter((t) => t.name !== 'list_bills');
    expect(await offered(alice.writeToken)).toEqual(others.map((t) => t.name));
    expect(await offered(alice.readToken)).toEqual(
      others.filter((t) => !t.writes).map((t) => t.name)
    );
  });

  test('an AI client connected through OAuth is refused bills', async () => {
    const real = Container.get(OAuthAccessTokenVerifier);
    Container.set(OAuthAccessTokenVerifier, {
      verify: async () => ({
        tokenId: 'oauth:test',
        userId: alice.userId,
        scopes: ['portfolio:read', 'offline_access'],
      }),
    } as unknown as OAuthAccessTokenVerifier);
    try {
      const token = `scani_oat_${'a'.repeat(40)}`;
      expect(await offered(token)).toEqual(await offered(alice.readToken));
      const result = await mcp(token, 'tools/call', { name: 'list_bills', arguments: {} });
      expect(result.isError).toBe(true);
    } finally {
      Container.set(OAuthAccessTokenVerifier, real);
    }
  });
});
