import { expect, test } from 'bun:test';
import * as schema from '@scani/db/schema';
import { CategoryBudgetError, CategoryBudgetService } from '@scani/domain/services';
import {
  makeToken,
  makeUser,
  restoreContainerAfterAll,
  withTestDb,
} from '@scani/domain/test-helpers';
import { eq } from 'drizzle-orm';
import { Container } from 'typedi';
import { loadDemoConfig, resetDemoConfig } from '../../../src/config/demo';
import { appRouter } from '../../../src/presentation/router';
import {
  buildAuthedContext,
  makeAuthedCaller,
  makeUnauthedCaller,
} from '../../helpers/test-caller';

restoreContainerAfterAll();
const input = {
  month: '2026-01',
  categoryId: crypto.randomUUID(),
  tokenId: crypto.randomUUID(),
  limit: '0',
};
test('budget routes require auth and strict input, taking the owner only from session', async () => {
  let seen: unknown[] = [];
  Container.set(CategoryBudgetService, {
    set: async (...args: unknown[]) => {
      seen = args;
      return input;
    },
  } as unknown as CategoryBudgetService);
  const user = {
    id: crypto.randomUUID(),
    email: 'budget@scani.local',
  } as typeof schema.users.$inferSelect;
  const caller = makeAuthedCaller(user);
  await expect(makeUnauthedCaller().categories.budgets.set(input)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  await expect(
    caller.categories.budgets.set({ ...input, userId: crypto.randomUUID() } as typeof input)
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  expect(await caller.categories.budgets.set(input)).toEqual(input);
  expect(seen).toEqual([user.id, input]);
});

test('successful and refused budget calls suppress financial bodies with logging enabled', async () => {
  const program = `
    import 'reflect-metadata';
    import { Container } from 'typedi';
    import { CategoryBudgetError, CategoryBudgetService } from '@scani/domain/services';
    import { HoldingTransactionRepository } from '@scani/domain/repositories';
    import { makeAuthedCaller } from './apps/backend/api/tests/helpers/test-caller';
    Container.set(CategoryBudgetService,{set:async(_owner,input)=>{if(input.limit==='987654321012345.123456789012345678')throw new Error('PRIVATE_DB_BUDGET_MARKER');if(input.limit==='876543210123456.123456789012345678')throw new CategoryBudgetError('CONFLICT','Refresh monthly limits.');return {financial:'PRIVATE_BUDGET_OUTPUT'};},copyPrevious:async()=>({financial:'PRIVATE_COPY_OUTPUT'})});
    Container.set(HoldingTransactionRepository,{findByRange:async()=>[{control:'VISIBLE_BUDGET_LOG_CONTROL'}]});
    const caller=makeAuthedCaller({id:crypto.randomUUID(),email:'synthetic@scani.local'});
    const input={month:'2026-01',categoryId:crypto.randomUUID(),tokenId:crypto.randomUUID(),limit:'765432101234567.123456789012345678'};
    await caller.categories.budgets.set(input);
    try{await caller.categories.budgets.set({...input,limit:'876543210123456.123456789012345678'});}catch{}
    try{await caller.categories.budgets.set({...input,limit:'987654321012345.123456789012345678'});}catch{}
    await caller.categories.budgets.copyPrevious({month:'2026-02'});
    await caller.transactions.list({});
  `;
  const process = Bun.spawn(['bun', '-e', program], {
    cwd: new URL('../../../../../..', import.meta.url).pathname,
    env: {
      ...Bun.env,
      LOG_REQUEST_BODIES: 'true',
      LOG_RESPONSE_BODIES: 'true',
      LOG_LEVEL: 'debug',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [output, errors, code] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  expect({ code, errors }).toEqual({ code: 0, errors: '' });
  expect(output).toContain('VISIBLE_BUDGET_LOG_CONTROL');
  for (const value of [
    '765432101234567.123456789012345678',
    '876543210123456.123456789012345678',
    'PRIVATE_BUDGET_OUTPUT',
    'PRIVATE_COPY_OUTPUT',
    'PRIVATE_DB_BUDGET_MARKER',
  ])
    expect(output).not.toContain(value);
});

test('demo and agent callers cannot set or copy monthly limits', async () => {
  const user = {
    id: crypto.randomUUID(),
    email: 'synthetic-guards@scani.local',
  } as typeof schema.users.$inferSelect;
  let calls = 0;
  Container.set(CategoryBudgetService, {
    set: async () => {
      calls++;
      return input;
    },
    copyPrevious: async () => {
      calls++;
      return { month: '2026-02', sourceMonth: '2026-01', copied: 0 };
    },
  } as unknown as CategoryBudgetService);
  const agent = appRouter.createCaller({
    ...buildAuthedContext(user),
    agentTokenId: crypto.randomUUID(),
  });
  for (const call of [
    () => agent.categories.budgets.set(input),
    () => agent.categories.budgets.copyPrevious({ month: '2026-02' }),
  ])
    await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const before = process.env.SCANI_DEMO_MODE;
  try {
    process.env.SCANI_DEMO_MODE = '1';
    resetDemoConfig();
    loadDemoConfig();
    const demo = makeAuthedCaller(user);
    for (const call of [
      () => demo.categories.budgets.set(input),
      () => demo.categories.budgets.copyPrevious({ month: '2026-02' }),
    ])
      await expect(call()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(calls).toBe(0);
  } finally {
    if (before === undefined) delete process.env.SCANI_DEMO_MODE;
    else process.env.SCANI_DEMO_MODE = before;
    resetDemoConfig();
  }
  await makeAuthedCaller(user).categories.budgets.set(input);
  expect(calls).toBe(1);
});

test('A setter maps true refusal safely and preserves omission on old absolute payloads', async () => {
  const seen: unknown[] = [];
  Container.set(CategoryBudgetService, {
    set: async (_id: string, value: Record<string, unknown>) => {
      seen.push(value);
      if (value.rolloverEnabled === true)
        throw new CategoryBudgetError('PRECONDITION_FAILED', 'Rollover enabling is not supported.');
      return value;
    },
  } as unknown as CategoryBudgetService);
  const user = {
    id: crypto.randomUUID(),
    email: 'a-refusal@test.invalid',
  } as typeof schema.users.$inferSelect;
  const caller = makeAuthedCaller(user);
  await expect(
    caller.categories.budgets.set({ ...input, rolloverEnabled: true })
  ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(await caller.categories.budgets.set(input)).toEqual(input);
  expect(Object.hasOwn(seen[1]!, 'rolloverEnabled')).toBe(false);
  expect(await caller.categories.budgets.set({ ...input, rolloverEnabled: false })).toMatchObject({
    rolloverEnabled: false,
  });
});

test('B route writes true through the native service and maps invalid removal without changing the row', async () => {
  await withTestDb(async (tx) => {
    const user = await makeUser(tx);
    const [fiat] = await tx
      .select()
      .from(schema.tokenTypes)
      .where(eq(schema.tokenTypes.code, 'fiat'));
    const token = await makeToken(tx, { typeId: fiat!.id });
    const [root] = await tx
      .insert(schema.transactionCategories)
      .values({ userId: user.id, name: 'Synthetic B route' })
      .returning();
    const service = new CategoryBudgetService();
    Container.set(CategoryBudgetService, {
      set: (owner, value) => service.set(owner, value, tx),
    } as CategoryBudgetService);
    const caller = makeAuthedCaller(user);
    const value = {
      month: '2026-01',
      categoryId: root!.id,
      tokenId: token.id,
      limit: '100',
      rolloverEnabled: true,
    };
    expect(await caller.categories.budgets.set(value)).toEqual(value);
    await expect(caller.categories.budgets.set({ ...value, limit: null })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(
      await tx
        .select()
        .from(schema.monthlyCategoryBudgets)
        .where(eq(schema.monthlyCategoryBudgets.userId, user.id))
    ).toMatchObject([{ limit: '100', rolloverEnabled: true }]);
  });
});
