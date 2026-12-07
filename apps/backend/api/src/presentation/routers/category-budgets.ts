import { CategoryBudgetError, CategoryBudgetService } from '@scani/domain/services';
import { categoryBudgetCopySchema, categoryBudgetSetSchema } from '@scani/shared';
import { TRPCError } from '@trpc/server';
import { Container } from 'typedi';
import { strictInput } from '../lib/strict-input';
import { requireAuth } from '../middleware/auth';
import { protectedProcedure, router } from '../trpc';

async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CategoryBudgetError)
      throw new TRPCError({ code: error.code, message: error.message });
    // Database errors can carry query parameters, including the saved financial value.
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Monthly limits could not be saved. Refresh before trying again.',
    });
  }
}
export const categoryBudgetsRouter = router({
  set: protectedProcedure
    .input(strictInput(categoryBudgetSetSchema))
    .mutation(async ({ ctx, input }) => {
      const { dbUser } = await requireAuth(ctx);
      return run(() => Container.get(CategoryBudgetService).set(dbUser.id, input));
    }),
  copyPrevious: protectedProcedure
    .input(strictInput(categoryBudgetCopySchema))
    .mutation(async ({ ctx, input }) => {
      const { dbUser } = await requireAuth(ctx);
      return run(() => Container.get(CategoryBudgetService).copyPrevious(dbUser.id, input));
    }),
});
