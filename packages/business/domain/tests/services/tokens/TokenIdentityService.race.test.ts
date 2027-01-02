import { afterAll, expect, test } from 'bun:test';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import type { DatabaseTransaction as ServiceTransaction } from '@scani/db/transaction';
import { ProviderRegistry } from '@scani/providers/core/registry';
import { eq } from 'drizzle-orm';
import { Container } from 'typedi';
import { TokenIdentityService } from '../../../src/services/tokens/TokenIdentityService';
import { restoreContainerAfterAll } from '../../../test/helpers';

// SCANI-152. Two people importing a coin nobody held before both look it up,
// find nothing and insert it. The second insert broke the unique index and the
// import said "BTC could not be saved". Committed transactions, because the
// race is between two of them; the row is removed afterwards.

restoreContainerAfterAll();
const symbol = `RACE${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

afterAll(async () => {
  await getDb().delete(schema.tokens).where(eq(schema.tokens.symbol, symbol));
});

test('a token somebody else creates between the lookup and the insert is used, not an error', async () => {
  const [type] = await getDb()
    .select()
    .from(schema.tokenTypes)
    .where(eq(schema.tokenTypes.code, 'crypto'));
  if (!type) throw new Error('the crypto token type is not seeded');
  const partial = { symbol, name: 'Race coin', typeId: type.id, providerMetadata: {} };
  const resolve = () =>
    getDb().transaction((tx) =>
      Container.get(TokenIdentityService).findOrCreateByIdentity(partial, tx as ServiceTransaction)
    );

  // Providers are asked after the lookup and before the insert, so the first
  // question is where the other person's whole import happens.
  let asked = 0;
  let other: Awaited<ReturnType<typeof resolve>> | undefined;
  Container.set(ProviderRegistry, {
    getIdentityEnrichers: () => [
      {
        providerKey: 'race',
        enrichTokenIdentity: async () => {
          asked += 1;
          if (asked === 1) other = await resolve();
          return null;
        },
      },
    ],
  } as unknown as ProviderRegistry);

  const mine = await resolve();
  // Control: both of them found nothing and went on to create it.
  expect(asked).toBe(2);
  expect(mine.id).toBe(other?.id as string);
});
