import '../../i18n-preload';

import { describe, expect, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';
import { AuthProvider } from '../../../src/contexts/AuthContext';
import { RealtimeProvider } from '../../../src/contexts/RealtimeContext';
import { trpc } from '../../../src/lib/trpc';
import { WalletImportResult } from '../../../src/v3/components/jobs/WalletImportResult';

/** A wallet review opened again after it was confirmed, in each state its import can be in. */

const REVIEW = {
  needsReview: true,
  chainsDetected: 1,
  chains: [
    {
      institutionId: 'eth',
      institutionName: 'Ethereum',
      snapshots: [{ externalId: 'a', balance: '2', tokenIdentity: { symbol: 'AAA' } }],
    },
  ],
};

function render(confirmation: { jobId: string; running: boolean } | null | undefined): string {
  const queryClient = new QueryClient();
  const client = trpc.createClient({ links: [httpBatchLink({ url: 'http://localhost/trpc' })] });
  return renderToStaticMarkup(
    <trpc.Provider client={client} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <StaticRouter location="/jobs/picker">
          <AuthProvider>
            <RealtimeProvider>
              <WalletImportResult result={REVIEW} jobId="picker" confirmation={confirmation} />
            </RealtimeProvider>
          </AuthProvider>
        </StaticRouter>
      </QueryClientProvider>
    </trpc.Provider>
  );
}

const PICKER = 'Import 1 holding';

describe('a confirmed wallet review opened again', () => {
  test('while the import runs: the way to it, and no picker', () => {
    const html = render({ jobId: 'import-1', running: true });
    expect(html).toContain('Your import is running');
    expect(html).toContain('/jobs/import-1');
    expect(html).not.toContain(PICKER);
  });

  test('after the import failed: said, and the picker is back', () => {
    const html = render({ jobId: 'import-1', running: false });
    expect(html).toContain('did not finish, and nothing was added');
    // First on the page: on a phone anything lower is cut off.
    expect(html.indexOf('did not finish')).toBeLessThan(html.indexOf('Detected holdings'));
    expect(html).toContain('/jobs/import-1');
    expect(html).toContain(PICKER);
  });

  test('never confirmed, or an api that does not say: the picker alone', () => {
    for (const confirmation of [null, undefined]) {
      const html = render(confirmation);
      expect(html).toContain(PICKER);
      expect(html).not.toContain('did not finish');
    }
  });
});
