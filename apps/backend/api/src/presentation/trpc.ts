import { procedureCallRecorder } from '@scani/db';
import { demoIdentity } from '@scani/domain/demo';
import {
  createComponentLogger,
  createTimer,
  generateRequestId,
  logConfig,
  sanitizeUrl,
} from '@scani/logging';
import { captureException, setSpanAttributes, withSpan } from '@scani/logging/sentry';
import type { InflowRateLimiter } from '@scani/rate-limiter';
import { initTRPC, TRPCError } from '@trpc/server';
import type { FetchCreateContextFnOptions } from '@trpc/server/adapters/fetch';
import type { BetterAuthInstance } from '../auth/better-auth';
import { isDemoMode } from '../config/demo';
import { enterProcedure } from '../lib/event-loop-stalls';
import { OverviewObservation } from '../lib/overview-observation';
import { readableError } from './lib/readable-error';
import { unrecognizedKeysFrom } from './lib/strict-input';
import { type AuthContext, createAuthContext } from './middleware/auth';

const trpcLogger = createComponentLogger('trpc');

// Injected at boot so tRPC's context creator can read Better-Auth sessions.
// Must be set before the first request — done in index.ts immediately after
// the Better-Auth instance is created.
let betterAuthRef: BetterAuthInstance | null = null;
export function setBetterAuthForContext(instance: BetterAuthInstance) {
  betterAuthRef = instance;
}

// Per-user rate limiter for session-revocation actions. Injected at boot the
// same way Better-Auth is — kept as a setter rather than passed via
// createContext options because the existing pattern is module-level
// dependency injection (createContext is handed straight to tRPC without
// a deps object).
let sessionRevokeLimiterRef: InflowRateLimiter | null = null;
export function setSessionRevokeLimiterForContext(instance: InflowRateLimiter) {
  sessionRevokeLimiterRef = instance;
}

/**
 * Resolved Better-Auth instance for routers that need to call the server
 * API directly (e.g. `sessions.list` wrapping `betterAuth.api.listSessions`).
 * Throws if the boot ordering is wrong; that's a configuration bug, not a
 * recoverable runtime condition.
 */
export function getBetterAuth(): BetterAuthInstance {
  if (!betterAuthRef) {
    throw new Error('Better-Auth not initialized — setBetterAuthForContext must be called at boot');
  }
  return betterAuthRef;
}

// Request-scoped cache that lives in context - shared across all procedures in a batch
type RequestCache = Map<string, unknown>;

// Create context type with request tracking, auth, and request-scoped cache
export type Context = {
  overviewObservation?: OverviewObservation;
  requestId: string;
  startTime: number;
  requestCache: RequestCache; // Shared cache for all procedures in this request
  // Raw request headers — threaded through so routers that wrap Better-
  // Auth server APIs (e.g. sessions.list, sessions.revoke) can pass the
  // caller's cookies straight back to `betterAuth.api.*`. Null for the
  // synthetic context used in tests / out-of-request code paths.
  headers: Headers | null;
  // Per-user limiter for session-revoke actions. Resolved once at boot
  // and exposed on every context so routers can call
  // `ctx.sessionRevokeLimiter.tryConsumeKey(...)` without reaching for
  // a module-global.
  sessionRevokeLimiter: InflowRateLimiter;
  /**
   * Set when an AI agent calls through `/mcp` with a personal access token
   * (SC-1614). Such a context is read-only: `readOnlyGuard` refuses every
   * mutation except the ones named in `agentWritablePaths`.
   */
  agentTokenId?: string | null;
  /**
   * The mutations one agent write tool may call (SC-1617), set by that tool
   * alone and only for a token holding the write scope. Empty on every read.
   */
  agentWritablePaths?: readonly string[];
} & AuthContext;

export const createContext = async (opts?: FetchCreateContextFnOptions): Promise<Context> => {
  const requestId = generateRequestId();
  const startTime = Date.now();
  const requestCache: RequestCache = new Map(); // Create ONE cache per HTTP request

  // Log incoming request
  if (opts?.req) {
    trpcLogger.info(
      {
        requestId,
        method: opts.req.method,
        url: sanitizeUrl(opts.req.url),
        userAgent: opts.req.headers.get('user-agent'),
        contentType: opts.req.headers.get('content-type'),
      },
      '🔄 Incoming tRPC request'
    );
  }

  // Create auth context. setBetterAuthForContext() must have been called
  // at boot — we assert it here so any misconfiguration fails loudly.
  if (!betterAuthRef) {
    throw new Error('Better-Auth not initialized — setBetterAuthForContext must be called at boot');
  }
  if (!sessionRevokeLimiterRef) {
    throw new Error(
      'Session-revoke limiter not initialized — setSessionRevokeLimiterForContext must be called at boot'
    );
  }
  // Demo mode does not resolve a session, and that is the point (SC-466 #1).
  // The dataset's scheduled reset deletes the demo user and rewrites it, which
  // cascades away every `user_sessions` row hanging off it — so a demo built on
  // a real session logs its visitor out on every reset, which is what SC-465
  // measured. There is no cookie here to invalidate: the identity is derived
  // from constants (`demoIdentity()` returns the same uuid the seeder writes),
  // so a reset is invisible to whoever is looking at the demo when it fires.
  const demoUser = isDemoMode() ? demoIdentity() : null;
  const authContext = demoUser
    ? {
        userId: demoUser.id,
        email: demoUser.email,
        isAuthenticated: true,
        sessionCreatedAt: null,
        dbUser: null,
      }
    : opts?.req
      ? await createAuthContext({ req: opts.req, betterAuth: betterAuthRef })
      : {
          userId: null,
          email: null,
          isAuthenticated: false,
          sessionCreatedAt: null,
          dbUser: null,
        };

  return {
    requestId,
    startTime,
    requestCache, // Pass the cache to all procedures
    headers: opts?.req?.headers ?? null,
    sessionRevokeLimiter: sessionRevokeLimiterRef,
    ...authContext,
  };
};

/**
 * The context an agent's tool call runs in (SC-1614): the token's owner,
 * no session, so no fresh-session check can pass, and `agentTokenId` set, so
 * `readOnlyGuard` refuses every mutation outside `agentWritablePaths`.
 */
export function createAgentContext(
  dbUser: NonNullable<AuthContext['dbUser']>,
  agentTokenId: string,
  agentWritablePaths: readonly string[] = []
): Context {
  if (!sessionRevokeLimiterRef) {
    throw new Error(
      'Session-revoke limiter not initialized — setSessionRevokeLimiterForContext must be called at boot'
    );
  }
  return {
    requestId: generateRequestId(),
    startTime: Date.now(),
    requestCache: new Map(),
    headers: null,
    sessionRevokeLimiter: sessionRevokeLimiterRef,
    userId: dbUser.id,
    email: dbUser.email ?? null,
    isAuthenticated: true,
    sessionCreatedAt: null,
    dbUser,
    agentTokenId,
    agentWritablePaths,
  };
}

// Initialize tRPC with logging
const t = initTRPC.context<Context>().create({
  errorFormatter({ shape, error, ctx }) {
    const duration = ctx ? Date.now() - ctx.startTime : undefined;

    // Log the error with context
    trpcLogger.error(
      {
        requestId: ctx?.requestId,
        error: {
          name: error.name,
          message: error.message,
          code: error.code,
          cause: error.cause,
          stack: error.stack,
        },
        duration: duration ? `${duration}ms` : undefined,
      },
      `❌ tRPC Error: ${error.message}`
    );

    return {
      ...shape,
      data: {
        ...shape.data,
        requestId: ctx?.requestId,
      },
    };
  },
});

/**
 * Surface an unknown-parameter refusal, which nothing else here would (SC-675).
 *
 * WHERE IT HAD TO GO, AND WHY THE OBVIOUS PLACE IS WRONG. tRPC v10 middlewares
 * do not THROW a failed `next()` — they return `{ ok: false, error }`. So the
 * `catch` block below, which is where this was written first and where every
 * instinct puts it, is a place an input-parse failure never reaches. It was
 * caught by checking that the log line actually appeared after a live refusal
 * rather than by reading the code, which is the only way this kind of miss is
 * ever caught: a hook that never fires and an event that never happens produce
 * the same silence.
 *
 * An `unrecognized_keys` refusal is a `BAD_REQUEST` and `isExpectedClientError`
 * skips every 4xx before Sentry — correctly, so ordinary client faults do not
 * drown real server errors. This one does not belong in that class: it says a
 * caller believes it is sending a parameter we do not accept, which is our own
 * client with a bug or a stale bundle mid-deploy. Before `strictInput` those
 * requests returned 200 with the key discarded and nobody could have seen them
 * at all; landing the refusal without landing this would move the silence
 * rather than remove it.
 */
function reportUnrecognizedKeys(
  error: unknown,
  meta: { path: string; type: string; ctx: Context }
): void {
  const keys = unrecognizedKeysFrom(error);
  if (!keys) return;
  trpcLogger.warn(
    {
      event: 'trpc.input.unrecognized_keys',
      requestId: meta.ctx.requestId,
      route: meta.path,
      keys,
    },
    `🚫 Unknown parameter(s) refused on ${meta.path}: ${keys.join(', ')}`
  );
  captureException(readableError(error, meta.path), {
    route: meta.path,
    type: meta.type,
    requestId: meta.ctx.requestId,
    unrecognizedKeys: keys.join(','),
    ...(meta.ctx.userId ? { userId: meta.ctx.userId } : {}),
  });
}

/**
 * Put every tRPC call on the performance trace (SC-751).
 *
 * NOTHING ELSE CREATES A SERVER SPAN ON THIS PROCESS. `@sentry/node`'s default
 * HTTP instrumentation patches `node:http`; the api is Elysia on `Bun.serve`,
 * which does not go through it. Before this middleware the only transactions
 * the project had ever stored were better-auth's five routes — better-auth
 * ships its own OpenTelemetry spans, so it instrumented itself while every
 * tRPC procedure, which is essentially the whole product surface, recorded
 * nothing. `withSpan`'s docblock carries the measurement.
 *
 * OUTERMOST, ahead of logging and the demo refusal, for two reasons. A call
 * refused by `readOnlyGuard` or by the auth middleware is still a call somebody
 * made and still costs latency, so the span has to enclose the refusal rather
 * than start after it. And `loggingMiddleware` reports exceptions to Sentry
 * from inside here, which is what gives those events a trace to attach to —
 * the tie between an api error and its originating request that SC-751 records
 * as missing.
 *
 * NOT `Sentry.trpcMiddleware()`, which exists and does the span part correctly.
 * It also calls `captureException` on every `{ ok: false }` result, and this
 * file deliberately does not: `isExpectedClientError` skips the 4xx codes so
 * ordinary client faults do not drown real server errors. Adopting the
 * first-party helper would report every UNAUTHORIZED poll of a protected
 * procedure as a Sentry error and quietly reverse that decision.
 *
 * A batched HTTP request holds N procedure calls and therefore produces N
 * sibling transactions, which is also what the first-party helper does. There
 * is no parent to nest them under, per the paragraph above.
 *
 * Declared as a named function rather than inlined so `trpc-tracing.test.ts`
 * can assert it is present and outermost in the SHIPPED procedure builders by
 * identity — a hook that never fires and an event that never happens produce
 * identical output, and this file already carries two scars from that.
 */
export function traceProcedureSpan<T>(opts: { path: string; next: () => Promise<T> }): Promise<T> {
  return withSpan({ name: `trpc/${opts.path}`, op: 'rpc.server' }, opts.next);
}

const tracingMiddleware = t.middleware(traceProcedureSpan);

// Logging middleware for all procedures
const loggingMiddleware = t.middleware(async ({ ctx, path, type, input, next }) => {
  const overview = path === 'dashboard.getOverview' ? new OverviewObservation() : undefined;
  const finishOverview = (ok: boolean) => {
    const fields = overview?.finish(ok);
    if (fields) {
      try {
        setSpanAttributes(fields);
      } catch {
        // Span observers cannot change the procedure result or its original error.
      }
    }
    return fields;
  };
  // Retained record of which procedures anything still calls (SC-742).
  //
  // BEFORE `next()`, not in a `finally` and not in the `catch`. The docblock
  // above this one records what the `catch` costs: tRPC v10 middlewares do
  // not throw a failed `next()`, so a hook placed there is born silent and
  // reads as correct. Counting the INVOCATION rather than the OUTCOME removes
  // the branch entirely — a refused, thrown and successful call all count,
  // which is what "is anything calling this" means. Buffered in memory; see
  // `procedure-call-recorder.ts` for why it never writes on the request path.
  procedureCallRecorder.record(path);

  const timer = createTimer();
  const procedureLogger = trpcLogger.child({
    requestId: ctx.requestId,
    procedure: path,
    type,
  });

  const privateFinancialData =
    path.startsWith('categories.rules.') ||
    path.startsWith('categories.budgets.') ||
    path === 'transactions.spending' ||
    path === 'transactions.spendingComparison' ||
    path === 'portfolio.getCashFunding';
  const logInput = logConfig.logRequestBodies && !privateFinancialData;
  const logOutput = logConfig.logResponseBodies && !privateFinancialData;
  const serializedInput = logInput && input !== undefined ? safeStringify(input) : undefined;

  procedureLogger.debug(
    {
      input:
        logInput && serializedInput
          ? serializedInput.length > 1000
            ? `[Large input: ${serializedInput.length} chars]`
            : input
          : undefined,
    },
    `⚡ Starting ${type} procedure: ${path}`
  );

  try {
    const leave = enterProcedure(path);
    let loopTime = { blockedMs: 0, lagSumMs: 0 };
    const result = await (overview
      ? next({ ctx: { ...ctx, overviewObservation: overview } })
      : next()
    ).finally(() => {
      loopTime = leave();
      // SC-1689: into its minute's row, so a memory spike names what ran.
      procedureCallRecorder.complete(path, {
        durationMs: timer.end(),
        loopBlockedMs: loopTime.blockedMs,
      });
    });
    const duration = timer.end();
    const overviewFields = finishOverview(result.ok);
    const serializedOutput =
      logOutput && result.ok && result.data !== undefined ? safeStringify(result.data) : undefined;

    if (result.ok) {
      procedureLogger.info(
        {
          duration: `${duration}ms`,
          ...overviewFields,
          loopBlockedMs: loopTime.blockedMs,
          loopLagSumMs: loopTime.lagSumMs,
          outputSize: serializedOutput ? serializedOutput.length : undefined,
          output:
            logOutput && serializedOutput
              ? serializedOutput.length > 1000
                ? `[Large output: ${serializedOutput.length} chars]`
                : result.data
              : undefined,
        },
        `✅ Procedure completed successfully: ${path}`
      );
    } else {
      procedureLogger.warn(
        {
          duration: `${duration}ms`,
          ...overviewFields,
          loopBlockedMs: loopTime.blockedMs,
          loopLagSumMs: loopTime.lagSumMs,
          error: result.error,
        },
        `⚠️ Procedure completed with error: ${path}`
      );
      reportUnrecognizedKeys(result.error, { path, type, ctx });
    }

    return result;
  } catch (error) {
    const duration = timer.end();

    procedureLogger.error(
      {
        duration: `${duration}ms`,
        ...finishOverview(false),
        error:
          error instanceof Error
            ? {
                name: error.name,
                message: error.message,
                stack: error.stack,
              }
            : error,
      },
      `💥 Procedure threw exception: ${path}`
    );

    // Capture to Sentry with route/user/requestId so triage isn't anonymous.
    // Skip TRPCError 4xx codes — those are intentional client-fault throws
    // (UNAUTHORIZED, BAD_REQUEST, NOT_FOUND, FORBIDDEN, CONFLICT) that
    // would otherwise drown out real server errors.
    if (!isExpectedClientError(error)) {
      captureException(readableError(error, path), {
        route: path,
        type,
        requestId: ctx.requestId,
        ...(ctx.userId ? { userId: ctx.userId } : {}),
      });
    }

    throw error;
  }
});

const CLIENT_ERROR_CODES = new Set([
  'BAD_REQUEST',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'METHOD_NOT_SUPPORTED',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNPROCESSABLE_CONTENT',
  'TOO_MANY_REQUESTS',
]);

function isExpectedClientError(error: unknown): boolean {
  return error instanceof TRPCError && CLIENT_ERROR_CODES.has(error.code);
}

const safeStringify = (value: unknown): string => {
  try {
    return JSON.stringify(value);
  } catch {
    return '[Unserializable payload]';
  }
};

/**
 * Demo mode is read-only, and this is where that is true (SC-466).
 *
 * Enforced on `type`, not on a list of procedure names: every mutation the
 * app has and every mutation it grows is covered the day it is written, and
 * nobody has to remember to add it here. It sits above the auth middleware so
 * a refused write says FORBIDDEN — "this deployment will not do that" — rather
 * than UNAUTHORIZED, which would be a lie in a session that is authenticated.
 *
 * The UI is deliberately NOT disabled to match. A greyed-out button is a
 * statement about the client; this is a statement about the server, and it is
 * the only one that survives someone opening a console.
 */
const readOnlyGuard = t.middleware(async ({ type, path, ctx, next }) => {
  if (isDemoMode() && type === 'mutation') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: `This is a read-only demo — '${path}' and every other write is refused by the server.`,
    });
  }
  if (ctx.agentTokenId && type === 'mutation' && !ctx.agentWritablePaths?.includes(path)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: `An agent token is read-only — '${path}' is refused.`,
    });
  }
  return next();
});

// Enhanced procedure with logging
// NOTE: Request cache is shared across all procedures via HTTP-level wrapper in index.ts
export const publicProcedure = t.procedure
  .use(tracingMiddleware)
  .use(loggingMiddleware)
  .use(readOnlyGuard);

// Protected procedure that requires authentication
// Note: dbUser is NOT checked here - it will be fetched lazily by requireAuth when needed
export const protectedProcedure = t.procedure
  .use(tracingMiddleware)
  .use(loggingMiddleware)
  .use(readOnlyGuard)
  .use(async ({ ctx, next }) => {
    if (!ctx.isAuthenticated || !ctx.userId) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Authentication required',
      });
    }
    return next({
      ctx: {
        ...ctx,
        userId: ctx.userId,
        email: ctx.email,
        dbUser: ctx.dbUser,
      },
    });
  });

// Create router
export const router = t.router;
