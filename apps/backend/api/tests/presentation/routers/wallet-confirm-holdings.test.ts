/**
 * Confirming a wallet review answers with a job's id and writes nothing in the
 * request, and the review opened again says whether that job still runs.
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import type * as schema from '@scani/db/schema';
import { UserJobRepository } from '@scani/domain/repositories';
import { restoreContainerAfterAll } from '@scani/domain/test-helpers';
import { ImportWalletAddressUseCase } from '@scani/domain/use-cases';
import type { UserJobDescriptor } from '@scani/queue';
import { BullMqEnqueueService, QueueClient } from '@scani/queue';
import { Container } from 'typedi';
import { makeAuthedCaller } from '../../helpers/test-caller';

restoreContainerAfterAll();

const USER = '00000000-0000-4000-8000-000000000001';
const PICKER = `wallet-import_${USER}_1`;
const CONFIRM = `wallet-import-confirm_${USER}_${PICKER}`;

type Row = Partial<schema.UserJob>;
let jobs: Map<string, Row>;
let queued: Map<string, { state: string; data: Record<string, unknown> }>;
let wroteInRequest: boolean;
/** The import's commit, where it comes between a discard's check and its stamp. */
let importEndsFirst: (() => void) | undefined;

beforeEach(() => {
  wroteInRequest = false;
  importEndsFirst = undefined;
  queued = new Map();
  jobs = new Map([
    [
      PICKER,
      {
        jobId: PICKER,
        userId: USER,
        jobName: 'wallet-import',
        state: 'completed',
        actionTakenAt: null,
        reviewOutcome: null,
        result: {
          needsReview: true,
          walletLabel: 'Savings',
          chains: [{ institutionId: 'eth', snapshots: [{ externalId: 'a' }, { externalId: 'b' }] }],
        },
      },
    ],
  ]);
  Container.set(UserJobRepository, {
    findOneMine: async (userId: string, jobId: string) => {
      const row = jobs.get(jobId);
      return row?.userId === userId ? row : null;
    },
    // As the real one: the first answer stands, and its stamp is given back.
    markActionTaken: async (_userId: string, jobId: string, outcome: string) => {
      importEndsFirst?.();
      const row = jobs.get(jobId);
      if (row && !row.actionTakenAt) {
        Object.assign(row, { actionTakenAt: new Date(), reviewOutcome: outcome });
      }
      return row?.actionTakenAt ?? null;
    },
  } as unknown as UserJobRepository);
  Container.set(ImportWalletAddressUseCase, {
    importFromReview: async () => {
      wroteInRequest = true;
      return { accounts: [], holdings: [], errors: [] };
    },
  } as unknown as ImportWalletAddressUseCase);
  // As the real one: an id still in the queue takes no second job.
  Container.set(BullMqEnqueueService, {
    add: async (descriptor: UserJobDescriptor<never>, data: never) => {
      const jobId = descriptor.computeJobId(data);
      if (!queued.has(jobId)) queued.set(jobId, { state: 'waiting', data });
      jobs.set(jobId, { jobId, userId: USER, jobName: descriptor.name, state: 'queued' });
      return jobId;
    },
  } as unknown as BullMqEnqueueService);
  Container.set(QueueClient, {
    get: () => ({
      getJob: async (jobId: string) => {
        const job = queued.get(jobId);
        return job && { getState: async () => job.state };
      },
    }),
  } as unknown as QueueClient);
});

const callerOf = (id: string) =>
  makeAuthedCaller({ id, email: `${id}@scani.local` } as typeof schema.users.$inferSelect);
const caller = callerOf(USER);
const keep = (...ids: string[]) => ({
  pickerJobId: PICKER,
  kept: ids.map((externalId) => ({ institutionId: 'eth', externalId })),
});

describe('wallet.confirmHoldings', () => {
  test("answers with the import's job id and writes nothing itself", async () => {
    const answer = await caller.wallet.confirmHoldings(keep('a'));

    expect(answer).toMatchObject({ jobId: CONFIRM });
    expect(wroteInRequest).toBe(false);
    expect(queued.get(CONFIRM)?.data).toMatchObject({
      userId: USER,
      pickerJobId: PICKER,
      kept: [{ institutionId: 'eth', externalId: 'a' }],
      label: 'Savings',
    });
  });

  test('a page from before the change still gets the number it says', async () => {
    const answer = await caller.wallet.confirmHoldings(keep('a', 'b'));
    expect(answer.holdingsCreated).toBe(2);
  });

  test('confirming again meets the import already queued', async () => {
    const first = await caller.wallet.confirmHoldings(keep('a'));
    const second = await caller.wallet.confirmHoldings(keep('a', 'b'));

    expect(second.jobId).toBe(first.jobId);
    expect(queued.size).toBe(1);
    expect(queued.get(CONFIRM)?.data.kept).toHaveLength(1);
  });

  test('confirming after the import ended gives its job and queues nothing', async () => {
    await caller.wallet.confirmHoldings(keep('a'));
    queued.clear();
    Object.assign(jobs.get(PICKER)!, { actionTakenAt: new Date(), reviewOutcome: 'imported' });

    expect(await caller.wallet.confirmHoldings(keep('a'))).toMatchObject({ jobId: CONFIRM });
    expect(queued.size).toBe(0);
  });

  test('a cancelled import that still stops is not confirmed again until it has', async () => {
    await caller.wallet.confirmHoldings(keep('a'));
    queued.get(CONFIRM)!.state = 'active';
    Object.assign(jobs.get(CONFIRM)!, { state: 'failed', failureReason: 'cancelled' });

    await expect(caller.wallet.confirmHoldings(keep('b'))).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(jobs.get(CONFIRM)?.failureReason).toBe('cancelled');

    queued.get(CONFIRM)!.state = 'failed';
    expect(await caller.wallet.confirmHoldings(keep('b'))).toMatchObject({ jobId: CONFIRM });
  });

  test('a discarded review is refused', async () => {
    Object.assign(jobs.get(PICKER)!, { actionTakenAt: new Date(), reviewOutcome: 'discarded' });

    await expect(caller.wallet.confirmHoldings(keep('a'))).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(queued.size).toBe(0);
  });

  test("another person's review is not found, and a row it never offered is refused", async () => {
    await expect(
      callerOf('00000000-0000-4000-8000-000000000002').wallet.confirmHoldings(keep('a'))
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(caller.wallet.confirmHoldings(keep('z'))).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(queued.size).toBe(0);
  });
});

describe('jobs.getMine on a wallet review', () => {
  const confirmation = async () => (await caller.jobs.getMine({ jobId: PICKER })).confirmation;

  test('nobody confirmed it: no import', async () => {
    expect(await confirmation()).toBeNull();
  });

  test('its import runs, then fails, then is gone from the queue', async () => {
    await caller.wallet.confirmHoldings(keep('a'));
    expect(await confirmation()).toEqual({ jobId: CONFIRM, running: true });
    queued.get(CONFIRM)!.state = 'failed';
    expect(await confirmation()).toEqual({ jobId: CONFIRM, running: false });
    queued.clear();
    expect(await confirmation()).toEqual({ jobId: CONFIRM, running: false });
  });
});

describe('discarding a wallet review from a page opened before it was confirmed', () => {
  const discard = () => caller.jobs.markActionTaken({ jobId: PICKER, outcome: 'discarded' });

  test('while its import runs, and after it: refused, never "nothing was imported"', async () => {
    await caller.wallet.confirmHoldings(keep('a'));
    await expect(discard()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(jobs.get(PICKER)?.actionTakenAt).toBeNull();

    queued.clear();
    Object.assign(jobs.get(PICKER)!, { actionTakenAt: new Date(), reviewOutcome: 'imported' });
    await expect(discard()).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('the import commits just before the stamp: refused', async () => {
    importEndsFirst = () =>
      Object.assign(jobs.get(PICKER)!, { actionTakenAt: new Date(), reviewOutcome: 'imported' });
    await expect(discard()).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('control: nobody confirmed it, or the import failed', async () => {
    await caller.wallet.confirmHoldings(keep('a'));
    queued.get(CONFIRM)!.state = 'failed';
    expect((await discard()).actionTakenAt).toBeInstanceOf(Date);
    expect(jobs.get(PICKER)?.reviewOutcome).toBe('discarded');
  });
});
