import { createComponentLogger } from '@scani/logging';
import { sql } from 'drizzle-orm';
import { type DbType, db } from './connection';

const txLogger = createComponentLogger('transaction');

/**
 * How long after the deadline a lock wait inside the transaction still runs, so
 * that the caller hears "timed out" and not the database's refusal of the wait.
 */
const LOCK_WAIT_PAST_DEADLINE_MS = 250;

/**
 * The limit for work no request waits for: a balance sync, a refresh or an
 * exchange import run as a job. Nobody is told to enter it again, so an early
 * "timed out" gains nothing and costs the whole run. It only ends a run that is
 * stuck; one statement, a lock wait included, still ends at `STATEMENT_TIMEOUT_MS`.
 * Keep it below the refresh job's 10 minute lock and the 30 minute limit of a
 * step of a scheduled group.
 */
export const BACKGROUND_TRANSACTION_TIMEOUT_MS = 5 * 60_000;

// Transaction type that works with Drizzle
export type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Database transaction type alias
export type DatabaseTransaction = Transaction;

// Database or Transaction type - use this when you need either
export type DbOrTransaction = DbType | Transaction;

// Transaction options
export interface TransactionOptions {
  /**
   * Timeout for the transaction in milliseconds. One that runs over it is
   * rolled back, never committed later.
   * Default: 5000ms (5 seconds)
   */
  timeout?: number;

  /**
   * Name/description for logging purposes
   */
  name?: string;

  /**
   * Whether to log transaction lifecycle events
   * Default: true
   */
  enableLogging?: boolean;
}

/**
 * Execute a function within a database transaction
 *
 * At the timeout the caller is told at once, while `fn` may still be waiting on
 * the database. Whatever it does after that is rolled back: a person told that
 * an edit failed enters it again, so it must not be booked as well.
 * Once `fn` has returned in time the commit is the answer, however long it takes.
 *
 * `fn` itself is not stopped. Until it ends, its transaction keeps its locks and
 * its connection, so a second try can wait behind the first. A lock wait begun
 * at the start ends with the limit, but one begun late in it may last as long again.
 *
 * @param fn - Function to execute within transaction
 * @param options - Transaction options
 * @returns Result of the function
 *
 * @example
 * ```typescript
 * const result = await withTransaction(async (tx) => {
 *   const user = await userRepo.create({ email: 'test@example.com' }, tx);
 *   const account = await accountRepo.create({ userId: user.id }, tx);
 *   return { user, account };
 * }, { name: 'createUserWithAccount', timeout: 10000 });
 * ```
 */
export async function withTransaction<T>(
  fn: (tx: Transaction) => Promise<T>,
  options: TransactionOptions = {}
): Promise<T> {
  const { timeout = 5000, name = 'unnamed-transaction', enableLogging = true } = options;

  const startTime = Date.now();

  if (enableLogging) {
    txLogger.debug({ name, timeout }, '🔄 Transaction starting');
  }

  const timedOut = () => new Error(`Transaction "${name}" timed out after ${timeout}ms`);
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        reject(timedOut());
      }, timeout);
    });

    const result = await Promise.race([
      db.transaction(async (tx) => {
        // The pool may have handed out a connection only after the deadline.
        if (expired) throw timedOut();
        // A wait the caller has given up on must not hold the locks and the
        // connection its transaction already has until the other side ends.
        const lockWait = Math.max(0, startTime + timeout - Date.now()) + LOCK_WAIT_PAST_DEADLINE_MS;
        await tx.execute(sql`SELECT set_config('lock_timeout', ${String(lockWait)}, true)`);
        const value = await fn(tx);
        if (expired) throw timedOut();
        clearTimeout(timer);
        return value;
      }),
      deadline,
    ]);

    const duration = Date.now() - startTime;

    if (enableLogging) {
      txLogger.info({ name, duration: `${duration}ms` }, '✅ Transaction committed');
    }

    return result;
  } catch (error) {
    const duration = Date.now() - startTime;

    if (enableLogging) {
      txLogger.error(
        {
          name,
          duration: `${duration}ms`,
          error: error instanceof Error ? error.message : String(error),
        },
        '❌ Transaction rolled back'
      );
    }

    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Helper to get database instance (transaction or regular db)
 * Useful in repositories to accept optional transaction parameter
 *
 * @example
 * ```typescript
 * class UserRepository {
 *   async findById(id: string, tx?: Transaction) {
 *     const database = getDb(tx);
 *     return database.select().from(users).where(eq(users.id, id));
 *   }
 * }
 * ```
 */
export function getDb(transaction?: Transaction): DbOrTransaction {
  return transaction || db;
}
