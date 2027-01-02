/**
 * Wallet Router
 * Handles crypto wallet import operations (async via BullMQ).
 */

import { randomUUID } from 'node:crypto';
import { UserJobRepository } from '@scani/domain/repositories';
import { WalletDiscoveryService } from '@scani/domain/services';
import { keptWalletChains } from '@scani/domain/use-cases';
import { WALLET_IMPORT, WALLET_IMPORT_CONFIRM, walletImportConfirmJobId } from '@scani/jobs';
import { createComponentLogger } from '@scani/logging';
import { isBurnAddress } from '@scani/providers/core';
import { BullMqEnqueueService, QueueClient } from '@scani/queue';
import { TRPCError } from '@trpc/server';
import { Container } from 'typedi';
import { z } from 'zod';
import { strictInput } from '../lib/strict-input';
import { requireAuth } from '../middleware/auth';
import { protectedProcedure, router } from '../trpc';

const logger = createComponentLogger('router:wallet');

const ImportWalletSchema = z.object({
  address: z
    .string()
    .min(1, 'Wallet address is required')
    .max(200, 'Wallet address is too long')
    // Nobody holds a burn address, and importing one reads every transfer
    // anyone ever sent to it (SC-1271).
    .refine((a) => !isBurnAddress(a), 'That is a burn address, not a wallet'),
  displayName: z.string().max(100, 'Display name is too long').optional(),
  chain: z.string().min(1).default('auto'),
  requestId: z.string().uuid(),
});

export const walletRouter = router({
  getSupportedChains: protectedProcedure.query(async () => {
    const chains = Container.get(WalletDiscoveryService).getAllSupportedChains();
    return chains.map((chain) => ({
      chainId: chain.chainId,
      name: chain.name,
      type: chain.type,
      nativeSymbol: chain.nativeSymbol,
      nativeName: chain.nativeName,
      isActive: chain.isActive,
    }));
  }),

  /**
   * Enqueue a wallet import job. Returns a jobId; the UI tracks the job
   * via WebSocket / jobs.status. Chain detection + balance fetching +
   * pricing all happen on the worker — this path used to take 5–15s
   * inline.
   */
  importAddress: protectedProcedure
    .input(strictInput(ImportWalletSchema))
    .mutation(async ({ input, ctx }) => {
      const { dbUser } = await requireAuth(ctx);
      logger.info(
        {
          userId: dbUser.id,
          address: input.address,
          chain: input.chain,
          requestId: input.requestId,
        },
        'Enqueuing wallet import job'
      );
      const jobId = await Container.get(BullMqEnqueueService).add(WALLET_IMPORT, {
        userId: dbUser.id,
        requestId: input.requestId,
        chain: input.chain,
        address: input.address,
        label: input.displayName,
      });
      return { jobId };
    }),

  /**
   * Enqueue the import of the rows a person kept of a wallet review.
   *
   * Only checks the answer; the `wallet-import-confirm` job writes it. One
   * review has one job id, so a second confirmation is given the import that
   * is queued, running or done, and the job itself imports a review once.
   */
  confirmHoldings: protectedProcedure
    .input(
      strictInput(
        z.object({
          pickerJobId: z.string().min(1),
          // Each entry identifies a snapshot from the picker payload by
          // (institutionId, externalId). externalId is whatever the
          // balance provider emitted (chain:contract for EVM ERC-20s,
          // 'native' for the chain native asset, mint address for SPL
          // tokens, etc.) — same shape used for in-memory dedup.
          kept: z
            .array(
              z.object({
                institutionId: z.string().min(1),
                externalId: z.string().min(1),
              })
            )
            .min(1, 'Pick at least one holding to keep'),
        })
      )
    )
    .mutation(async ({ ctx, input }) => {
      const { dbUser } = await requireAuth(ctx);
      const repo = Container.get(UserJobRepository);
      const job = await repo.findOneMine(dbUser.id, input.pickerJobId);
      if (!job) throw new TRPCError({ code: 'NOT_FOUND', message: 'Job not found' });
      const chains = keptWalletChains(job.result, input.kept);
      // `holdingsCreated` is for a page loaded before this became a job: it
      // says the number in its toast and does not know the job's id.
      const holdingsCreated = (chains ?? []).reduce((n, chain) => n + chain.snapshots.length, 0);
      if (job.actionTakenAt) {
        const jobId = walletImportConfirmJobId(dbUser.id, input.pickerJobId);
        if (job.reviewOutcome === 'imported' && (await repo.findOneMine(dbUser.id, jobId))) {
          return { jobId, holdingsCreated };
        }
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This wallet import has already been confirmed.',
        });
      }
      if (chains === null) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Job has no review payload to confirm.',
        });
      }
      if (chains.length === 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'None of the kept selections matched the picker payload.',
        });
      }
      // The queue keeps a cancelled import until its worker stops, and would
      // run that one's choice instead of this one.
      const importJobId = walletImportConfirmJobId(dbUser.id, input.pickerJobId);
      const earlier = await repo.findOneMine(dbUser.id, importJobId);
      if (earlier?.failureReason === 'cancelled') {
        const queued = await Container.get(QueueClient).get().getJob(importJobId);
        if (queued && (await queued.getState()) === 'active') {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'The import you cancelled is still stopping. Try again in a moment.',
          });
        }
      }
      const { walletLabel } = job.result as { walletLabel?: unknown };
      const jobId = await Container.get(BullMqEnqueueService).add(WALLET_IMPORT_CONFIRM, {
        userId: dbUser.id,
        requestId: randomUUID(),
        pickerJobId: input.pickerJobId,
        kept: input.kept,
        label: typeof walletLabel === 'string' ? walletLabel : undefined,
      });
      return { jobId, holdingsCreated };
    }),
});
