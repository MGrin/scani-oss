import { signIn } from '../../fixtures/auth';
import { expect, test } from '../../fixtures/test';

/**
 * SCANI-143. The file field's input was `display: none`: Tab went past it, so
 * without a mouse nobody could choose a file. The DOM spec of the field holds
 * its name; that a real browser stops there, shows it, and opens its chooser by
 * key can only be seen here.
 */
const SCREENS = [
  { what: 'Upload a file', path: '/import', prompt: 'Choose a file, or drop one here' },
  {
    what: 'Upload an invoice',
    path: '/documents/upload',
    prompt: 'Choose an invoice, or drop one here',
  },
];

for (const { what, path, prompt } of SCREENS) {
  test(`${what}: Tab reaches the file field, and Enter and Space open the chooser`, async ({
    page,
  }, testInfo) => {
    await signIn({ page, testInfo });
    await page.goto(path);
    const field = page.getByLabel(prompt);
    // The test's first page load: on CI's Vite dev server the page's 660 modules
    // were still arriving nearly 8s after the goto, past the 5s an assertion gets. So
    // this waits for the field itself, within the test's own budget.
    await field.waitFor({ state: 'attached' });

    const focused = () => field.evaluate((input) => input === document.activeElement);
    for (let stops = 0; stops < 60 && !(await focused()); stops += 1) {
      await page.keyboard.press('Tab');
    }
    expect(await focused(), 'Tab never stopped at the file field').toBe(true);

    const ring = await field.evaluate(
      (input) => getComputedStyle(input.closest('label') as HTMLElement).boxShadow
    );
    expect(ring, 'the zone shows no focus ring').not.toBe('none');

    // One listener for both keys: Playwright catches choosers only while one is
    // attached, and turning that on races a key pressed straight after.
    let opened = 0;
    page.on('filechooser', () => {
      opened += 1;
    });
    await page.evaluate(() => null);
    for (const [index, key] of ['Enter', 'Space'].entries()) {
      await page.keyboard.press(key);
      await expect.poll(() => opened, { message: `${key} opened no chooser` }).toBe(index + 1);
      expect(await focused(), `${key} moved the focus away`).toBe(true);
    }
  });
}
