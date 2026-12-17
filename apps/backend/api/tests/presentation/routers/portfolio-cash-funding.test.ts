import { beforeEach, expect, spyOn, test } from 'bun:test';
import type * as schema from '@scani/db/schema';
import {
  AccountCashFundingDataError,
  AccountCashFundingNotFoundError,
  AccountCashFundingService,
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
  email: 'funding@scani.local',
} as typeof schema.users.$inferSelect;
const input = {
  accountId: '16530000-0000-4000-8000-000000000001',
  currencyId: '16530000-0000-4000-8000-000000000002',
  month: '2026-01',
};
const amounts = {
  incoming: '100',
  outgoing: '1',
  net: '99',
  ownedTransferIncoming: '0',
  ownedTransferOutgoing: '0',
  fees: '0',
};
const report = () => ({
  ...input,
  symbol: 'USD',
  name: 'US Dollar',
  generatedAt: '2026-03-01T00:00:00.000Z',
  window: {
    fromInclusive: '2026-01-01T00:00:00.000Z',
    monthEndExclusive: '2026-02-01T00:00:00.000Z',
    effectiveTo: '2026-02-01T00:00:00.000Z',
    effectiveToInclusive: false,
    durationMs: 2678400000,
  },
  coverage: {
    unresolvedCandidates: 0,
    unresolvedReasons: {
      'unknown-kind': 0,
      'conflicting-facts': 0,
      'missing-link': 0,
      'invalid-quantity': 0,
      'invalid-split': 0,
      'imputed-movement': 0,
      'unsupported-link': 0,
    },
    nonFundingReasons: {
      'internal-movement': 0,
      income: 0,
      opening: 0,
      correction: 0,
      'synthetic-arrival': 0,
      return: 0,
      zero: 0,
    },
    otherCurrencyCostCandidates: 0,
  },
  status: 'complete' as const,
  known: amounts,
  totals: amounts,
});
beforeEach(() =>
  expect(Object.hasOwn(appRouter._def.procedures, 'portfolio.getCashFunding')).toBe(true)
);
test('procedure owns user scope, strictly validates selectors and validates output', async () => {
  let owner = '';
  Container.set(AccountCashFundingService, {
    read: async (id: string) => {
      owner = id;
      return report();
    },
  } as unknown as AccountCashFundingService);
  expect(await makeAuthedCaller(user).portfolio.getCashFunding(input)).toEqual(report());
  expect(owner).toBe(user.id);
  await expect(makeUnauthedCaller().portfolio.getCashFunding(input)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  await expect(
    makeAuthedCaller(user).portfolio.getCashFunding({ ...input, userId: user.id } as never)
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  Container.set(AccountCashFundingService, {
    read: async () => ({ ...report(), known: { ...amounts, net: '1' } }),
  } as unknown as AccountCashFundingService);
  await expect(makeAuthedCaller(user).portfolio.getCashFunding(input)).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });
});
test('domain refusals and unexpected query causes are sanitized without attaching causes', async () => {
  for (const [error, code] of [
    [new AccountCashFundingNotFoundError(), 'NOT_FOUND'],
    [new AccountCashFundingDataError(), 'PRECONDITION_FAILED'],
    [
      new Error('PRIVATE_FUNDING_SQL', { cause: new Error('PRIVATE_FUNDING_PARAMS') }),
      'INTERNAL_SERVER_ERROR',
    ],
  ] as const) {
    Container.set(AccountCashFundingService, {
      read: async () => {
        throw error;
      },
    } as unknown as AccountCashFundingService);
    try {
      await makeAuthedCaller(user).portfolio.getCashFunding(input);
      throw new Error('Expected refusal');
    } catch (e) {
      expect(e).toMatchObject({ code });
      expect((e as Error).cause).toBeUndefined();
      expect((e as Error).message).not.toContain('PRIVATE_');
    }
  }
});
test('server demo refuses before user lookup and domain resolution', async () => {
  const previous = process.env.SCANI_DEMO_MODE;
  const get = spyOn(Container, 'get');
  try {
    process.env.SCANI_DEMO_MODE = '1';
    resetDemoConfig();
    const ctx = buildAuthedContext(user);
    ctx.dbUser = null;
    await expect(appRouter.createCaller(ctx).portfolio.getCashFunding(input)).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    expect(get.mock.calls.some(([s]) => s === AccountCashFundingService)).toBe(false);
  } finally {
    get.mockRestore();
    if (previous === undefined) delete process.env.SCANI_DEMO_MODE;
    else process.env.SCANI_DEMO_MODE = previous;
    resetDemoConfig();
  }
});

for (const instrumented of [false, true])
  test(`actual financial SQL/body logs stay private with ${instrumented ? 'input scoring' : 'shipped middleware order'}`, async () => {
    const program = `
 import 'reflect-metadata';
 import { drizzle } from 'drizzle-orm/postgres-js';
 import { sql } from 'drizzle-orm';
 import { client, getDb } from '@scani/db/connection';
 import { Container } from 'typedi';
 import { AccountCashFundingService } from '@scani/domain/services';
 import { HoldingTransactionRepository } from '@scani/domain/repositories';
 import { spendingFixture } from './packages/business/domain/test/helpers/category-spending';
 import { makeHolding } from './packages/business/domain/test/helpers/factories-extra';
 import { makeAuthedCaller } from './apps/backend/api/tests/helpers/test-caller';
 import { appRouter } from './apps/backend/api/src/presentation/router';
 const privateWriter=drizzle(client,{logger:false});
 const f=await spendingFixture(privateWriter);
 const sentinel='987654321.000000000000000001';await f.row({kind:'deposit',ledgerKind:'inflow',quantity:sentinel});
 const group=crypto.randomUUID();const hidden=await makeHolding(privateWriter,{userId:f.user.id,accountId:f.account.id,tokenId:f.token.id,isHidden:true,hiddenBy:'user'});const arrival=await f.row({holdingId:hidden.id,kind:'deposit',ledgerKind:'transfer_in',quantity:sentinel,transferGroupId:group});await f.row({kind:'withdraw',ledgerKind:'transfer_out',quantity:'-987654322.000000000000000001',transferGroupId:group,transferReview:'split',transferReviewSplit:[{decision:'paired',quantity:sentinel,matchTransactionId:arrival.id},{decision:'fee',quantity:'1'}]});
 const service=new AccountCashFundingService();const nativeRead=service.read.bind(service);let calls=0;
 const repo=Container.get(HoldingTransactionRepository);const originalSum=repo.sumCashFundingParts.bind(repo);
 repo.sumCashFundingParts=async(parts,tx)=>{if(calls===3)await tx.execute(sql\`select \${sentinel}::numeric/0\`);return await originalSum(parts,tx);};
 Container.set(AccountCashFundingService,{read:async(owner,input)=>{calls++;if(calls===2)await f.row({kind:'unknown',ledgerKind:null,quantity:'1'});if(calls===4)throw new Error('PRIVATE_FUNDING_SQL',{cause:new Error('PRIVATE_FUNDING_CAUSE')});return await nativeRead(owner,input);}});
 ${instrumented ? `for(const path of ['portfolio.getCashFunding','transactions.list'])appRouter._def.procedures[path]._def.middlewares.unshift(({rawInput,next})=>next({input:rawInput}));` : ''}
 const caller=makeAuthedCaller(f.user);const input={accountId:f.account.id,currencyId:f.token.id,month:'2026-01'};
 const outcomes=[];
 for(let i=0;i<4;i++){try{outcomes.push((await caller.portfolio.getCashFunding(input)).status);}catch(e){if(e.cause||e.message.includes('PRIVATE')||e.message.includes(sentinel))throw new Error('unsafe refusal');outcomes.push(e.code);}}
 Container.set(HoldingTransactionRepository,{findByRange:async()=>[{marker:'VISIBLE_FUNDING_OUTPUT'}]});
 await caller.transactions.list({search:'VISIBLE_FUNDING_INPUT'});
 await getDb().execute(sql\`select \${'VISIBLE_FUNDING_SQL'}::text control\`);
 console.log(JSON.stringify({verification:'cash funding native calls',calls,outcomes,selectedAccountId:f.account.id,selectedCurrencyId:f.token.id}));
 await privateWriter.execute(sql\`delete from users where id=\${f.user.id}::uuid\`);
 await client.end({timeout:0});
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
        LOG_SQL_QUERIES: 'true',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [output, errors, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    const receiptDirectory = Bun.env.SC1653_CASH_FUNDING_TEST_RECEIPTS;
    if (receiptDirectory) {
      expect(Bun.env.DATABASE_URL).toBe(Bun.env.SC1653_CASH_FUNDING_TEST_DB_URL);
      await Bun.write(`${receiptDirectory}/funding-sql-body-${instrumented}.jsonl`, output);
    }
    const logLines = output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const proof = logLines.find((r) => r.verification === 'cash funding native calls');
    expect(proof).toBeDefined();
    const emitted = logLines
      .filter((r) => r !== proof)
      .map((r) => JSON.stringify(r))
      .join('\n');
    if (proof) {
      expect(emitted).not.toContain(proof.selectedAccountId);
      expect(emitted).not.toContain(proof.selectedCurrencyId);
    }
    expect({ code, errors }).toEqual({ code: 0, errors: '' });
    expect(output.includes('VISIBLE_FUNDING_INPUT')).toBe(instrumented);
    expect(output).toContain('VISIBLE_FUNDING_OUTPUT');
    expect(output).toContain('VISIBLE_FUNDING_SQL');
    expect(output).toContain('"calls":4');
    expect(output).toContain(
      '["complete","partial","PRECONDITION_FAILED","INTERNAL_SERVER_ERROR"]'
    );
    for (const marker of [
      '987654321.000000000000000001',
      'PRIVATE_FUNDING',
      '[Large output:',
      '[Large input:',
    ])
      expect(output).not.toContain(marker);
    const records = output
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((r) => r.procedure === 'portfolio.getCashFunding');
    expect(records.length).toBeGreaterThanOrEqual(8);
    for (const record of records)
      for (const key of ['input', 'output', 'outputSize']) expect(record).not.toHaveProperty(key);
  }, 30000);
