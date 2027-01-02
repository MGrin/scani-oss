import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { db } from '@scani/db/connection';
import * as schema from '@scani/db/schema';
import { eq, inArray, like, sql } from 'drizzle-orm';
import { makeAuthedCaller } from '../../helpers/test-caller';

// An institution a user typed in stayed in their own list for good. Removing it
// must never take anything with it: every foreign key to `institutions` cascades.

const suffix = randomUUID().slice(0, 8);
type User = typeof schema.users.$inferSelect;

let alice: User;
let mallory: User;
let institutionTypeId: string;
let accountTypeId: string;
let currencyTypeId: string;
let currencyId: string;

async function makeUser(name: string): Promise<User> {
  const [user] = await db
    .insert(schema.users)
    .values({ email: `remove-${name}-${suffix}@scani.local`, name, baseCurrencyId: currencyId })
    .returning();
  return user!;
}

async function makeInstitution(
  name: string,
  values: Partial<typeof schema.institutions.$inferInsert> = {}
): Promise<string> {
  const [row] = await db
    .insert(schema.institutions)
    .values({
      name: `Remove ${name} ${suffix}`,
      typeId: institutionTypeId,
      createdByUserId: alice.id,
      ...values,
    })
    .returning();
  return row!.id;
}

const makeAccount = (institutionId: string, values = {}) =>
  db
    .insert(schema.accounts)
    .values({
      userId: alice.id,
      institutionId,
      name: 'Main',
      typeId: accountTypeId,
      ...values,
    })
    .returning();

const remove = (user: User, id: string) => makeAuthedCaller(user).institutions.remove({ id });
const codeOf = (attempt: Promise<unknown>) =>
  attempt.then(
    () => 'removed',
    (error: { code?: string }) => error.code ?? String(error)
  );
const exists = async (id: string) =>
  (await db.select().from(schema.institutions).where(eq(schema.institutions.id, id))).length === 1;
const accountsAt = (id: string) =>
  db.select().from(schema.accounts).where(eq(schema.accounts.institutionId, id));
const removable = async (user: User) =>
  (await makeAuthedCaller(user).institutions.listRemovable()).map((i) => i.id);

/** Resolves once another connection waits for a lock on a row of `institutions`. */
async function untilBlocked(statement: string) {
  for (let i = 0; i < 300; i++) {
    const [row] = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from pg_stat_activity
      where wait_event_type = 'Lock' and pid <> pg_backend_pid() and query ilike ${statement}
    `);
    if (row && row.n > 0) return;
    await Bun.sleep(10);
  }
  throw new Error(`nothing waited for a lock: ${statement}`);
}

function gate() {
  let open = () => {};
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, passed };
}

beforeAll(async () => {
  const [currencyType] = await db
    .insert(schema.tokenTypes)
    .values({ code: `remove-cur-${suffix}`, name: 'Remove currency type' })
    .returning();
  currencyTypeId = currencyType!.id;
  const [currency] = await db
    .insert(schema.tokens)
    .values({ symbol: `R${suffix}`, name: 'Remove currency', typeId: currencyTypeId })
    .returning();
  currencyId = currency!.id;
  const [institutionType] = await db
    .insert(schema.institutionTypes)
    .values({ code: `remove-${suffix}`, name: 'Remove type' })
    .returning();
  institutionTypeId = institutionType!.id;
  const [accountType] = await db
    .insert(schema.accountTypes)
    .values({ code: `remove-acct-${suffix}`, name: 'Remove account type' })
    .returning();
  accountTypeId = accountType!.id;
  alice = await makeUser('alice');
  mallory = await makeUser('mallory');
});

afterAll(async () => {
  await db.delete(schema.users).where(inArray(schema.users.id, [alice.id, mallory.id]));
  await db.delete(schema.institutions).where(like(schema.institutions.name, `Remove %${suffix}`));
  await db.delete(schema.accountTypes).where(eq(schema.accountTypes.id, accountTypeId));
  await db.delete(schema.institutionTypes).where(eq(schema.institutionTypes.id, institutionTypeId));
  await db.delete(schema.tokens).where(eq(schema.tokens.id, currencyId));
  await db.delete(schema.tokenTypes).where(eq(schema.tokenTypes.id, currencyTypeId));
});

describe('institutions.remove', () => {
  test('an own institution goes once its last account is deleted', async () => {
    const caller = makeAuthedCaller(alice);
    const added = await caller.batchOperations.ensureAccount({
      institution: { name: `Remove Typed ${suffix}`, typeId: institutionTypeId },
      account: { name: 'Main', typeId: accountTypeId },
    });
    const id = added.institutionId!;
    expect(await removable(alice)).not.toContain(id);
    expect(await codeOf(remove(alice, id))).toBe('CONFLICT');
    expect(await accountsAt(id)).toHaveLength(1);

    await caller.accounts.delete({ id: added.accountId! });
    expect(await removable(alice)).toContain(id);
    expect(await codeOf(remove(alice, id))).toBe('removed');
    expect(await exists(id)).toBe(false);
    expect((await caller.institutions.getAll()).map((i) => i.id)).not.toContain(id);
    expect(await codeOf(remove(alice, id))).toBe('NOT_FOUND');
  });

  test.each([
    ['a catalogue row', { isVerified: true, createdByUserId: null }],
    ['a row that was the user’s and is now verified', { isVerified: true }],
  ])('%s is refused as shared', async (name, values) => {
    const id = await makeInstitution(name, values);
    expect(await codeOf(remove(alice, id))).toBe('FORBIDDEN');
    expect(await removable(alice)).not.toContain(id);
    expect(await exists(id)).toBe(true);
  });

  test('another user’s institution is not found, and stays', async () => {
    const id = await makeInstitution('Foreign');
    expect(await codeOf(remove(mallory, id))).toBe('NOT_FOUND');
    expect(await removable(mallory)).not.toContain(id);
    expect(await exists(id)).toBe(true);
  });

  test.each([
    ['hidden', { isHidden: true }],
    ['inactive', { isActive: false }],
  ])('a %s account still counts', async (name, values) => {
    const id = await makeInstitution(`With ${name}`);
    await makeAccount(id, values);
    expect(await codeOf(remove(alice, id))).toBe('CONFLICT');
    expect(await removable(alice)).not.toContain(id);
    expect(await accountsAt(id)).toHaveLength(1);
  });
});

const references: Record<string, (institutionId: string) => Promise<unknown>> = {
  user_integration_credentials: (institutionId) =>
    db.insert(schema.userIntegrationCredentials).values({
      userId: alice.id,
      institutionId,
      encryptedCredentials: {},
      credentialsType: 'api_key',
      // A disconnected one still holds the stored key.
      isActive: false,
    }),
  holding_exclusions: (institutionId) =>
    db
      .insert(schema.holdingExclusions)
      .values({ userId: alice.id, institutionId, externalId: 'native' }),
  institution_blockchain_mappings: (institutionId) =>
    db
      .insert(schema.institutionBlockchainMappings)
      .values({ institutionId, chainId: 'test', chainType: 'evm' }),
  credential_pool_state: (institutionId) =>
    db.insert(schema.credentialPoolState).values({ userId: alice.id, institutionId }),
  user_wallets: (institutionId) =>
    db.insert(schema.userWallets).values({
      userId: alice.id,
      walletAddress: `test-${institutionId}`,
      institutionIds: [institutionId],
    }),
};

describe('nothing that refers to an institution goes with it', () => {
  test.each(Object.keys(references))('a row in %s refuses the removal', async (table) => {
    const id = await makeInstitution(table);
    expect(await removable(alice)).toContain(id);
    await references[table]!(id);
    expect(await codeOf(remove(alice, id))).toBe('PRECONDITION_FAILED');
    expect(await removable(alice)).not.toContain(id);
    expect(await exists(id)).toBe(true);
  });

  test('every foreign key to institutions is one the removal checks', async () => {
    const rows = await db.execute<{ name: string }>(sql`
      select distinct conrelid::regclass::text as name from pg_constraint
      where contype = 'f' and confrelid = 'institutions'::regclass
    `);
    const checked = [
      'accounts',
      ...Object.keys(references).filter((table) => table !== 'user_wallets'),
    ];
    expect(rows.map((r) => r.name).sort()).toEqual(checked.sort());
  });
});

describe('an account added at the same moment', () => {
  test('first: the removal waits for it, sees it and refuses', async () => {
    const id = await makeInstitution('Race account first');
    const inserted = gate();
    const held = gate();
    const adding = db.transaction(async (tx) => {
      await tx
        .insert(schema.accounts)
        .values({ userId: alice.id, institutionId: id, name: 'Main', typeId: accountTypeId });
      inserted.open();
      await held.passed;
    });
    await inserted.passed;
    const removing = codeOf(remove(alice, id));
    try {
      await untilBlocked('%"institutions"%for update%');
    } finally {
      held.open();
    }
    await adding;
    expect(await removing).toBe('CONFLICT');
    expect(await accountsAt(id)).toHaveLength(1);
  });

  test('second: it waits for the removal and is not added', async () => {
    const id = await makeInstitution('Race removal first');
    const locked = gate();
    const held = gate();
    // Nothing else uses this table, so locking it stops the removal alone, at
    // its reference check: after it has locked the institution.
    const holding = db.transaction(async (tx) => {
      await tx.execute(sql`lock table credential_pool_state in access exclusive mode`);
      locked.open();
      await held.passed;
    });
    await locked.passed;
    const removing = codeOf(remove(alice, id));
    let adding: Promise<string> | undefined;
    try {
      await untilBlocked('%credential_pool_state%');
      adding = codeOf(
        makeAuthedCaller(alice).batchOperations.ensureAccount({
          account: { institutionId: id, name: 'Late', typeId: accountTypeId },
        })
      );
      await untilBlocked('insert into "accounts"%');
    } finally {
      held.open();
    }
    await holding;
    expect(await removing).toBe('removed');
    expect(await adding).not.toBe('removed');
    expect(await exists(id)).toBe(false);
    expect(await accountsAt(id)).toHaveLength(0);
  });
});
