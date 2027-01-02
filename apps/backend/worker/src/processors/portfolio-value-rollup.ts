import { RollupPortfolioValueDailyUseCase } from '@scani/domain/use-cases';
import { PORTFOLIO_VALUE_ROLLUP_SCHEDULE } from '@scani/jobs';
import { createComponentLogger } from '@scani/logging';
import { ScheduledJobProcessor } from '@scani/queue';
import { emitEntityChange } from '@scani/realtime';
import { Container, Service } from 'typedi';
import { requestMissedHistory } from '../lib/missed-history';

const logger = createComponentLogger('processor:portfolio-value-rollup');

const ROLLUP_DAYS = 30;

@Service()
export class PortfolioValueRollupProcessor extends ScheduledJobProcessor {
  readonly descriptor = PORTFOLIO_VALUE_ROLLUP_SCHEDULE;

  protected async handle(): Promise<void> {
    const startTime = Date.now();
    logger.info('🕐 Starting portfolio value rollup');
    try {
      const useCase = Container.get(RollupPortfolioValueDailyUseCase);
      const summary = await useCase.execute({ lookbackDays: ROLLUP_DAYS });
      logger.info(
        {
          usersProcessed: summary.usersProcessed,
          daysComputed: summary.daysComputed,
          errorCount: summary.errors.length,
          totalMs: Date.now() - startTime,
        },
        '✅ Portfolio value rollup complete'
      );
      // Each user whose chart was rewritten, told once, so an open app
      // refetches it (SC-1600). Fire-and-forget: a lost event costs freshness.
      for (const userId of summary.rolledUpUserIds) {
        try {
          emitEntityChange({
            entityType: 'portfolio',
            operationType: 'sync',
            userId,
            data: { reason: 'portfolio-value-rollup' },
          });
        } catch (error) {
          logger.warn({ userId, error }, 'Failed to announce a rolled-up chart');
        }
      }
      if (summary.errors.length > 0) {
        logger.warn(
          { errors: summary.errors.slice(0, 10) },
          'Some users failed to roll up (showing first 10)'
        );
      }
      // The rollup is stored by now, and a retry of it would only repeat it.
      try {
        await requestMissedHistory(ROLLUP_DAYS);
      } catch (error) {
        logger.error({ error }, 'Could not look for missed history; the next night looks again');
      }
    } catch (error) {
      logger.error(
        {
          error: error instanceof Error ? error.message : String(error),
          totalMs: Date.now() - startTime,
        },
        '❌ Portfolio value rollup failed'
      );
      throw error;
    }
  }
}
