import { afterEach, describe, expect, test } from 'bun:test';
import { UPLOADED_FILE_MAX_BYTES } from '@scani/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FileDropField } from '@/v3/components/capture/FileDropField';

/**
 * SC-1492. A file over the upload limit was refused only after the upload, by
 * the presign route as a raw issue list or by the worker minutes later. The
 * field now refuses it when it is chosen, in the place a wrong format is
 * refused. A file of exactly the limit is the control: without it, a field
 * refusing every file would pass the first test.
 *
 * Runs in the DOM process `packages/frontend/ui/tests/helpers/dom-specs.ts`
 * starts; assertions read strings, never nodes (see `mount-dom.ts`).
 */

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

async function mountField(onFile: (file: File | null) => void): Promise<HTMLInputElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <FileDropField
        inputId="import-file"
        accept=".csv"
        file={null}
        onFile={onFile}
        validate={() => null}
        formats="CSV"
        prompt="Choose a file, or drop one here"
      />
    );
  });
  return container.querySelector('input[type="file"]') as HTMLInputElement;
}

async function choose(file: File): Promise<{ chosen: (File | null)[]; markup: string }> {
  const chosen: (File | null)[] = [];
  const input = await mountField((next) => chosen.push(next));
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  return { chosen, markup: document.body.innerHTML };
}

describe('the file field refuses a file over the upload limit', () => {
  test('an oversized file is refused in place, naming its size and the limit', async () => {
    const file = new File([new Uint8Array(13_002_342)], 'statement.csv', { type: 'text/csv' });
    const { chosen, markup } = await choose(file);
    expect(chosen.length).toBe(1);
    expect(chosen[0] === null).toBe(true);
    expect(markup).toContain('This file is 12 MB. The limit is 8 MB.');
    expect(markup).toContain('role="alert"');
  });

  test('CONTROL: a file of exactly the limit is taken', async () => {
    const file = new File([new Uint8Array(UPLOADED_FILE_MAX_BYTES)], 'statement.csv', {
      type: 'text/csv',
    });
    const { chosen, markup } = await choose(file);
    expect(chosen.length).toBe(1);
    expect(chosen[0] === file).toBe(true);
    expect(markup).not.toContain('The limit is');
  });
});

/**
 * SCANI-143. The input was `display: none`, so Tab went past the field and a
 * screen reader never named it. Enter and Space on a focused file input are the
 * browser's own; that they open the chooser is held in a real one, by
 * `apps/e2e/tests/imports/file-field-keyboard.spec.ts`.
 */
describe('the file field is a stop for Tab and has a name', () => {
  /** Happy-dom loads no Tailwind, so the class that took the field away is spelled out. */
  const withHiddenRule = () => {
    const style = document.createElement('style');
    style.textContent = '.hidden { display: none }';
    document.body.appendChild(style);
  };

  const isTabStop = (input: HTMLInputElement) =>
    input.tabIndex >= 0 && !input.disabled && getComputedStyle(input).display !== 'none';

  const textOf = (ids: string | null) =>
    (ids ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '');

  test('the input can be reached, and takes focus', async () => {
    withHiddenRule();
    const input = await mountField(() => {});
    expect(isTabStop(input)).toBe(true);
    input.focus();
    expect(document.activeElement === input).toBe(true);
  });

  test('CONTROL: the same input under `hidden` is no stop', async () => {
    withHiddenRule();
    const input = await mountField(() => {});
    input.className = 'hidden';
    expect(isTabStop(input)).toBe(false);
  });

  test('its name is the prompt, and its description the formats, then the refusal', async () => {
    const input = await mountField(() => {});
    expect(textOf(input.getAttribute('aria-labelledby'))).toEqual([
      'Choose a file, or drop one here',
    ]);
    expect(textOf(input.getAttribute('aria-describedby'))[0]).toContain('CSV');
    expect(input.getAttribute('aria-invalid')).toBe(null);

    const file = new File([new Uint8Array(UPLOADED_FILE_MAX_BYTES + 1)], 'big.csv');
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(textOf(input.getAttribute('aria-describedby'))[0]).toContain('The limit is');
    expect(input.getAttribute('aria-invalid')).toBe('true');
  });
});
