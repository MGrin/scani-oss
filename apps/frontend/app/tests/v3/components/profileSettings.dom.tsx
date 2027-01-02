import '../../i18n-preload';
import { expect, mock, test } from 'bun:test';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { httpBatchLink } from '@trpc/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { FormatLocaleProvider } from '../../../src/contexts/FormatLocaleContext';
import { trpc } from '../../../src/lib/trpc';
import { SETTINGS_KEYS } from '../helpers/render-settings';

// The Vite-only locale loader, which `bun test` cannot import; nothing else
// in this process can have it loaded.
mock.module('@/i18n', () => ({
  AVAILABLE_LANGUAGES: [{ code: 'en', name: 'English', nativeName: 'English' }],
  locales: { change: async () => undefined },
}));
const { ProfileSettings } = await import('../../../src/v3/components/settings/ProfileSettings');

/**
 * SCANI-152. The form was filled by an effect after the render the person's
 * details arrived in. That one render read as edited: it said "Changes will
 * auto-save" below the form and moved Cost basis 42 px, and on a slow device it
 * lived long enough that opening Settings sent a save of the empty form, which
 * the server refused. A static render runs no effect, so it is that render.
 */
test('the form is filled, and not edited, in the first render that has the person', () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(SETTINGS_KEYS.profile, {
    name: 'Ivy Calder',
    email: 'ivy@example.test',
    baseCurrencyId: 'gbp-id',
  });
  const trpcClient = trpc.createClient({
    links: [httpBatchLink({ url: 'http://localhost/trpc' })],
  });
  const html = renderToStaticMarkup(
    <trpc.Provider client={trpcClient} queryClient={client}>
      <QueryClientProvider client={client}>
        <FormatLocaleProvider>
          <ProfileSettings />
        </FormatLocaleProvider>
      </QueryClientProvider>
    </trpc.Provider>
  );
  expect(html).toContain('value="Ivy Calder"');
  const notice = html.match(/<p aria-live="polite"[^>]*>(.*?)<\/p>/);
  expect(notice?.[1]).toBe('');
});
