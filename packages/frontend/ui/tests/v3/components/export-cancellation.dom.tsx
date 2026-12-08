import { expect, test } from 'bun:test';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ExportSheet } from '../../../src/v3/components/data-view/ExportSheet';

test('opt-in sheet freezes settings, cancels preparation, rejects duplicate dispatch, and isolates close/reopen runs', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const finish: Array<() => void> = [];
  let cancels = 0;
  let opens!: (value: boolean) => void;
  function App() {
    const [open, setOpen] = useState(true);
    opens = setOpen;
    return (
      <ExportSheet
        open={open}
        onOpenChange={setOpen}
        subject="synthetic overview"
        scopes={[{ key: 'all', label: 'All' }]}
        actionLabel={() => 'Write file'}
        formats={['csv', 'xlsx']}
        onCancelExport={() => {
          cancels++;
        }}
        onExport={() => new Promise<void>((resolve) => finish.push(resolve))}
      />
    );
  }
  const button = (text: string) => {
    const found = Array.from(document.querySelectorAll('button')).find(
      (node) => node.textContent === text
    );
    if (!found) throw new Error(`Missing ${text}`);
    return found;
  };
  try {
    await act(async () => root.render(<App />));
    act(() => {
      button('Write file').click();
      button('Write file').click();
    });
    expect(finish).toHaveLength(1);
    expect(document.querySelector<HTMLButtonElement>('[aria-pressed]')?.disabled).toBe(true);
    expect(document.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(true);
    expect(button('Cancel').disabled).toBe(false);
    await act(async () => button('Cancel').click());
    expect(cancels).toBeGreaterThan(0);
    await act(async () => opens(true));
    await act(async () => button('Write file').click());
    expect(finish).toHaveLength(2);
    await act(async () => finish[0]!());
    expect(document.body.textContent).toContain('Preparing');
    await act(async () => finish[1]!());
    expect(document.body.textContent).not.toContain('Write file');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

for (const dismissal of ['shell', 'external'] as const) {
  test(`default uncancellable export keeps its latch across ${dismissal} close/reopen, then restores usability`, async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const finish: Array<() => void> = [];
    let opens!: (value: boolean) => void;
    function App() {
      const [open, setOpen] = useState(true);
      opens = setOpen;
      return (
        <ExportSheet
          open={open}
          onOpenChange={setOpen}
          subject="synthetic default export"
          scopes={[{ key: 'all', label: 'All' }]}
          actionLabel={() => 'Write default file'}
          onExport={() => new Promise<void>((resolve) => finish.push(resolve))}
        />
      );
    }
    const button = (text: string) => {
      const found = Array.from(document.querySelectorAll('button')).find(
        (node) => node.textContent === text
      );
      if (!found) throw new Error(`Missing ${text}`);
      return found;
    };
    try {
      await act(async () => root.render(<App />));
      await act(async () => button('Write default file').click());
      expect(finish).toHaveLength(1);
      if (dismissal === 'shell')
        await act(async () =>
          Array.from(document.querySelectorAll('button'))
            .find(
              (node) =>
                node.textContent === 'Close' || node.getAttribute('aria-label') === 'Close export'
            )!
            .click()
        );
      else await act(async () => opens(false));
      await act(async () => opens(true));
      const primary = Array.from(document.querySelectorAll('button')).find(
        (node) =>
          node.textContent === 'Write default file' || node.textContent?.includes('Preparing')
      )!;
      expect(primary.disabled).toBe(true);
      await act(async () => primary.click());
      expect(finish).toHaveLength(1);
      await act(async () => finish[0]!());
      expect(button('Write default file').disabled).toBe(false);
      await act(async () => button('Write default file').click());
      expect(finish).toHaveLength(2);
      await act(async () => finish[1]!());
    } finally {
      await act(async () => root.unmount());
      host.remove();
      document.body.innerHTML = '';
    }
  });
}
