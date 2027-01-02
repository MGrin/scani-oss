import { afterEach, describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { AuthProvider } from '@/contexts/AuthContext';
import { RealtimeProvider } from '@/contexts/RealtimeContext';
import { trpc } from '@/lib/trpc';
import { JobDetailPage } from '@/v3/pages/JobDetailPage';

/** The pages of a wallet import when it ends, and when it is confirmed once more. */

const PICKER = 'wallet-import_u_1';
const IMPORT = 'wallet-import-confirm_u_1';

const realFetch = globalThis.fetch;
let root: Root | undefined;
let client: QueryClient | undefined;
let rows: Record<string, Record<string, unknown>> = {};

afterEach(async () => {
  await act(async () => root?.unmount());
  client?.clear();
  document.body.innerHTML = '';
  globalThis.fetch = realFetch;
});

const row = (over: Record<string, unknown>) => ({
  userId: 'u',
  state: 'completed',
  progress: 1,
  payloadSummary: {},
  attemptsMade: 1,
  attemptsAllowed: 3,
  userFacingError: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  startedAt: '2026-12-01T10:00:01.000Z',
  finishedAt: '2026-12-01T10:00:09.000Z',
  actionTakenAt: null,
  reviewOutcome: null,
  deadAt: null,
  failureReason: null,
  retry: { available: false, reason: 'not_failed' },
  confirmation: null,
  result: null,
  ...over,
});
const review = (over: Record<string, unknown>) =>
  row({
    jobId: PICKER,
    jobName: 'wallet-import',
    result: {
      needsReview: true,
      chainsDetected: 1,
      chains: [
        {
          institutionId: 'eth',
          institutionName: 'Ethereum',
          snapshots: [{ externalId: 'a', balance: '2', tokenIdentity: { symbol: 'AAA' } }],
        },
      ],
    },
    ...over,
  });
const theImport = (over: Record<string, unknown>) =>
  row({ jobId: IMPORT, jobName: 'wallet-import-confirm', ...over });
const CANCELLED = {
  state: 'failed',
  failureReason: 'cancelled',
  deadAt: '2026-12-01T10:00:09.000Z',
};

function answer(path: string, input: { jobId?: string } | undefined): unknown {
  const job = rows[input?.jobId ?? ''];
  if (path === 'jobs.getMine') return job;
  if (path === 'jobs.status') return job ? { state: job.state, progress: 0 } : null;
  if (path === 'wallet.confirmHoldings') {
    rows[IMPORT] = theImport({ state: 'queued', finishedAt: null });
    return { jobId: IMPORT, holdingsCreated: 1 };
  }
  return [];
}

async function open(jobId: string) {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (!url.pathname.startsWith('/trpc/')) return Response.json(null);
    const inputs = JSON.parse(String(init?.body ?? url.searchParams.get('input') ?? '{}'));
    const paths = url.pathname.replace('/trpc/', '').split(',');
    return Response.json(paths.map((path, i) => ({ result: { data: answer(path, inputs[i]) } })));
  }) as typeof fetch;
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000, networkMode: 'always' } },
  });
  const rpc = trpc.createClient({ links: [httpBatchLink({ url: 'http://api.test/trpc' })] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <trpc.Provider client={rpc} queryClient={client!}>
        <QueryClientProvider client={client!}>
          <MemoryRouter initialEntries={[`/jobs/${jobId}`]}>
            <AuthProvider>
              <RealtimeProvider>
                <Link to={`/jobs/${PICKER}`}>To the list</Link>
                <Routes>
                  <Route path="/jobs/:jobId" element={<JobDetailPage />} />
                </Routes>
              </RealtimeProvider>
            </AuthProvider>
          </MemoryRouter>
        </QueryClientProvider>
      </trpc.Provider>
    );
  });
}

const page = () => document.body.textContent ?? '';

/** Waits for the page to say `text`; the page itself asks every few seconds. */
async function says(text: string) {
  for (let tries = 0; tries < 80 && !page().includes(text); tries += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  }
  expect(page()).toContain(text);
}

async function press(label: string) {
  const found = [...document.querySelectorAll<HTMLElement>('button, a')].find(
    (element) => element.textContent?.trim() === label
  );
  if (!found) throw new Error(`Nothing to press: ${label}`);
  await act(async () => found.click());
}

describe('the pages of a wallet import', () => {
  // The import's row reads `failed` between two attempts, and the page took that
  // for the end: it asked once, heard "still running" and never asked again.
  test('the list stops saying that its import runs when the import is done', async () => {
    rows = {
      [PICKER]: review({ confirmation: { jobId: IMPORT, running: true } }),
      [IMPORT]: theImport({ state: 'failed' }),
    };
    await open(PICKER);
    await says('Your import is running');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });

    rows[PICKER] = review({
      actionTakenAt: '2026-12-01T10:01:00.000Z',
      reviewOutcome: 'imported',
    });
    rows[IMPORT] = theImport({});

    await says('Wallet imported');
    expect(page()).not.toContain('Your import is running');
  }, 20_000);

  test('confirmed again after a cancel, the import opens as new and not as cancelled', async () => {
    rows = {
      [PICKER]: review({ confirmation: { jobId: IMPORT, running: false } }),
      [IMPORT]: theImport(CANCELLED),
    };
    await open(PICKER);
    await says('did not finish');
    await press('Open the import');
    await says('You stopped this job');
    await press('To the list');
    await says('did not finish');

    await press('Import 1 holding');
    for (let tries = 0; tries < 50 && !document.querySelector('[role=progressbar]'); tries += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
    }

    expect(Boolean(document.querySelector('[role=progressbar]'))).toBe(true);
    expect(page()).not.toContain('You stopped this job');
  }, 20_000);
});
