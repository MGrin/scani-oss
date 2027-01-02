import type { UserJobBase, UserJobDescriptor } from '@scani/queue';
import { z } from 'zod';
import { jobIdOf } from '../job-id';
import { JOB_NAMES } from '../job-names';
import { RETRY_EXTERNAL } from '../retry-policies';

export interface WalletImportConfirmJob extends UserJobBase {
  /** The finished `wallet-import` job whose review was answered. */
  pickerJobId: string;
  /** The review rows to import, by the keys its payload gives them. */
  kept: Array<{ institutionId: string; externalId: string }>;
  label?: string;
}

const walletImportConfirmSchema: z.ZodType<WalletImportConfirmJob> = z.object({
  userId: z.string().min(1),
  requestId: z.string().min(1),
  pickerJobId: z.string().min(1),
  kept: z
    .array(z.object({ institutionId: z.string().min(1), externalId: z.string().min(1) }))
    .min(1),
  label: z.string().optional(),
});

/** One id per review, so confirming it again meets the import already queued. */
export const walletImportConfirmJobId = (userId: string, pickerJobId: string): string =>
  jobIdOf(JOB_NAMES.walletImportConfirm, userId, pickerJobId);

export const WALLET_IMPORT_CONFIRM: UserJobDescriptor<WalletImportConfirmJob> = {
  name: JOB_NAMES.walletImportConfirm,
  schema: walletImportConfirmSchema,
  defaultOpts: {
    ...RETRY_EXTERNAL,
    removeOnComplete: 100,
    removeOnFail: 500,
  },
  computeJobId: (d) => walletImportConfirmJobId(d.userId, d.pickerJobId),
  summarizePayload: (d) => ({ label: d.label, holdings: d.kept.length }),
};
