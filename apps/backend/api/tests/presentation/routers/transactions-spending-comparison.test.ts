import { expect, spyOn, test } from 'bun:test';
import type * as schema from '@scani/db/schema';
import {
  CategorySpendingDataError,
  CategorySpendingNotFoundError,
  CategorySpendingService,
} from '@scani/domain/services';
import { restoreContainerAfterAll } from '@scani/domain/test-helpers';
import { Container } from 'typedi';
import { resetDemoConfig } from '../../../src/config/demo';
import { appRouter } from '../../../src/presentation/router';
import {
  buildAuthedContext,
  makeAuthedCaller,
  makeUnauthedCaller,
} from '../../helpers/test-caller';

restoreContainerAfterAll();
const user = {
  id: crypto.randomUUID(),
  email: 'pair@scani.local',
} as typeof schema.users.$inferSelect;
const input = { month: '2026-03', compareMonth: '2026-02' };

test('comparison derives its owner, validates scope and sanitizes unexpected errors', async () => {
  let owner: string | undefined;
  Container.set(CategorySpendingService, {
    readComparison: async (id: string) => {
      owner = id;
      return { paired: true };
    },
  } as unknown as CategorySpendingService);
  expect(await makeAuthedCaller(user).transactions.spendingComparison(input)).toMatchObject({
    paired: true,
  } as never);
  expect(owner).toBe(user.id);
  await expect(makeUnauthedCaller().transactions.spendingComparison(input)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  await expect(
    makeAuthedCaller(user).transactions.spendingComparison({ ...input, detail: {} } as never)
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  for (const [error, code, message] of [
    [new CategorySpendingNotFoundError(), 'NOT_FOUND', 'Spending selection not found.'],
    [
      new CategorySpendingDataError(),
      'PRECONDITION_FAILED',
      'Spending data needs attention. Check your recorded transactions.',
    ],
    [
      new Error('PRIVATE_QUERY_AMOUNT', { cause: new Error('PRIVATE_SQL_PARAMS') }),
      'INTERNAL_SERVER_ERROR',
      'Spending comparison could not be loaded. Refresh before trying again.',
    ],
  ] as const) {
    Container.set(CategorySpendingService, {
      readComparison: async () => {
        throw error;
      },
    } as unknown as CategorySpendingService);
    try {
      await makeAuthedCaller(user).transactions.spendingComparison(input);
      throw new Error('Expected refusal');
    } catch (actual) {
      expect(actual).toMatchObject({ code, message });
      expect((actual as Error).cause).toBeUndefined();
    }
  }
});

test('server demo refuses comparison before auth lookup or service resolution while ordinary reads remain available', async () => {
  const previous = process.env.SCANI_DEMO_MODE;
  const get = spyOn(Container, 'get');
  try {
    process.env.SCANI_DEMO_MODE = '1';
    resetDemoConfig();
    const context = buildAuthedContext(user);
    context.dbUser = null;
    await expect(
      appRouter.createCaller(context).transactions.spendingComparison(input)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(get.mock.calls.some(([service]) => service === CategorySpendingService)).toBe(false);
    Container.set(CategorySpendingService, {
      read: async () => ({ ordinary: true }),
    } as unknown as CategorySpendingService);
    expect(
      await makeAuthedCaller(user).transactions.spending({ month: input.month })
    ).toMatchObject({ ordinary: true } as never);
    await expect(makeUnauthedCaller().transactions.spendingComparison(input)).rejects.toMatchObject(
      { code: 'UNAUTHORIZED' }
    );
  } finally {
    get.mockRestore();
    if (previous === undefined) delete process.env.SCANI_DEMO_MODE;
    else process.env.SCANI_DEMO_MODE = previous;
    resetDemoConfig();
  }
});

for (const instrumented of [false, true])
  test(`real debug body logs suppress pairs with ${instrumented ? 'test-only input scoring' : 'unmodified middleware ordering'}`, async () => {
    const accountId = '16530000-0000-4000-8000-000000000001';
    const program = `
    import 'reflect-metadata';
    import { Container } from 'typedi';
    import { CategorySpendingService, CategorySpendingDataError } from '@scani/domain/services';
    import { HoldingTransactionRepository } from '@scani/domain/repositories';
    import { makeAuthedCaller } from './apps/backend/api/tests/helpers/test-caller';
    import { appRouter } from './apps/backend/api/src/presentation/router';
    ${
      instrumented
        ? `// Test-only input before the shipped logger; every original middleware still executes.
    for(const path of ['transactions.spendingComparison','transactions.list']){
      appRouter._def.procedures[path]._def.middlewares.unshift(({rawInput,next})=>next({input:rawInput}));
    }`
        : ''
    }
    let calls=0;
    Container.set(CategorySpendingService, {readComparison: async()=>{
      calls++;
      if(calls===3) throw new CategorySpendingDataError();
      if(calls===4) throw new Error('PRIVATE_PAIR_QUERY_987654321.000000000000000001',{cause:new Error('PRIVATE_PAIR_CAUSE')});
      return {primaryTotal:'987654321.000000000000000001',delta:'-0.000000000000000001',marker:'PRIVATE_PAIR_OUTPUT'+(calls===2?'x'.repeat(2000):'')};
    }});
    Container.set(HoldingTransactionRepository,{findByRange:async()=>[{marker:'VISIBLE_PAIR_CONTROL_OUTPUT'}]});
    const caller=makeAuthedCaller({id:crypto.randomUUID(),email:'pair-log@scani.local'});
    for(let i=0;i<4;i++){
      try {await caller.transactions.spendingComparison({month:'2026-03',compareMonth:'2026-02',accountId:'${accountId}'});}
      catch(e){if(e.cause || e.message.includes('PRIVATE')) throw new Error('unsafe error');}
    }
    await caller.transactions.list({search:'VISIBLE_PAIR_CONTROL_INPUT'});
    console.log(JSON.stringify({verification:'comparison service invoked',calls}));
  `;
    const child = Bun.spawn(['bun', '-e', program], {
      cwd: new URL('../../../../../..', import.meta.url).pathname,
      env: {
        ...Bun.env,
        NODE_ENV: 'test',
        LOG_LEVEL: 'debug',
        LOG_PRETTY: 'false',
        LOG_REQUEST_BODIES: 'true',
        LOG_RESPONSE_BODIES: 'true',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [output, errors, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, errors }).toEqual({ code: 0, errors: '' });
    // The shipped logger runs before parsing. The additional control supplies input without changing production ordering.
    expect(output.includes('VISIBLE_PAIR_CONTROL_INPUT')).toBe(instrumented);
    expect(output).toContain('VISIBLE_PAIR_CONTROL_OUTPUT');
    expect(output).toContain('"calls":4');
    for (const marker of [
      accountId,
      'PRIVATE_PAIR',
      '987654321.000000000000000001',
      '-0.000000000000000001',
      '[Large output:',
      '[Large input:',
    ])
      expect(output).not.toContain(marker);
    const records = output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((record) => record.procedure === 'transactions.spendingComparison');
    expect(records.length).toBeGreaterThanOrEqual(8);
    for (const record of records) {
      for (const field of ['input', 'output', 'outputSize'])
        expect(record).not.toHaveProperty(field);
      expect(record.requestId).toBeString();
    }
  });
