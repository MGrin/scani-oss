import { describe, expect, test } from 'bun:test';
import { isProductFile, judge, readNoneReason } from '../check-pr-release-line';

const PRODUCT = 'packages/business/domain/src/services/index.ts';
const PLAIN = 'Read the exports of three more brokers';

describe('which files are the product', () => {
  test.each([
    PRODUCT,
    'apps/backend/worker/src/index.ts',
    'apps/frontend/app/public/sw.js',
    'packages/infra/db/src/migrations/20260828114215_example.sql',
    'packages/business/domain/src/use-cases/SendTestNotificationUseCase.ts',
    'docker-compose.prod.yml',
    'scripts/self-host.sh',
  ])('%s is', (path) => {
    expect(isProductFile(path)).toBe(true);
  });

  test.each([
    'packages/business/domain/tests/services/a.test.ts',
    'packages/business/domain/test/helpers/db.ts',
    'packages/business/domain/test-preload.ts',
    'apps/frontend/app/tests/v3/components/a.dom.tsx',
    'apps/frontend/docs/src/content/docs/index.md',
    'apps/e2e/fixtures/a.ts',
    'packages/infra/db/README.md',
    '.github/workflows/ci.yml',
    'scripts/check-docs.ts',
    // A dependency update is these and nothing else.
    'bun.lock',
    'package.json',
    'apps/backend/api/package.json',
    'patches/postgres@3.4.9.patch',
  ])('%s is not', (path) => {
    expect(isProductFile(path)).toBe(false);
  });
});

describe('a product change brings its line', () => {
  test('commits that are all plain sentences are refused', () => {
    const verdict = judge({ files: [PRODUCT], subjects: [PLAIN], body: '' });
    expect(verdict).toEqual({ ok: false, because: 'no-line', product: [PRODUCT] });
  });

  test('so are commits whose type is hidden in the notes', () => {
    const subjects = ['refactor: move a helper', 'test: cover it', 'chore: tidy'];
    expect(judge({ files: [PRODUCT], subjects, body: '' }).ok).toBe(false);
  });

  test.each(['feat: a', 'fix(ui): a', 'perf: a', 'revert: a', 'refactor!: a'])(
    'one commit "%s" among plain ones is enough',
    (subject) => {
      expect(judge({ files: [PRODUCT], subjects: [PLAIN, subject], body: '' }).ok).toBe(true);
    }
  );

  test('a change without product files needs none', () => {
    const files = ['scripts/check-docs.ts', 'bun.lock'];
    expect(judge({ files, subjects: [PLAIN], body: '' }).ok).toBe(true);
  });

  test('an override in the body is judged in place of the commits it replaces', () => {
    const override = (message: string) => `BEGIN_COMMIT_OVERRIDE\n${message}\nEND_COMMIT_OVERRIDE`;
    const change = { files: [PRODUCT], subjects: [PLAIN] };
    expect(judge({ ...change, body: override('fix: a') }).ok).toBe(true);
    expect(judge({ files: [PRODUCT], subjects: ['fix: a'], body: override('chore: a') }).ok).toBe(
      false
    );
  });
});

describe('saying that no line is needed', () => {
  test.each([
    'Release note: none — only log wording changed',
    '**Release note:** none, only log wording changed',
    '- release note: None (only log wording changed)',
  ])('"%s" passes', (line) => {
    const verdict = judge({
      files: [PRODUCT],
      subjects: [PLAIN],
      body: `Text.\r\n\r\n${line}\r\n`,
    });
    expect(verdict.ok).toBe(true);
  });

  test.each(['Release note: none', 'Release note: none.', 'Release note: none — n/a'])(
    '"%s" gives no reason and is refused',
    (line) => {
      const verdict = judge({ files: [PRODUCT], subjects: [PLAIN], body: line });
      expect(verdict.ok === false && verdict.because).toBe('no-reason');
    }
  );

  test('a mention in a comment or in the middle of a sentence does not count', () => {
    expect(readNoneReason('<!-- \nRelease note: none — the reason goes here\n-->')).toBeNull();
    expect(readNoneReason('You can write Release note: none — and a reason')).toBeNull();
  });

  test('the template as it stands does not say it', async () => {
    const template = new URL('../../.github/PULL_REQUEST_TEMPLATE.md', import.meta.url);
    expect(readNoneReason(await Bun.file(template).text())).toBeNull();
  });
});

describe('the workflow asks the question', () => {
  test('in the required job, on edits too, with the history it needs', async () => {
    const workflow = Bun.YAML.parse(
      await Bun.file(new URL('../../.github/workflows/pr-title.yml', import.meta.url)).text()
    ) as {
      on: { pull_request: { types: string[] } };
      jobs: { check: { steps: { run?: string; if?: string; with?: Record<string, unknown> }[] } };
    };
    const { steps } = workflow.jobs.check;
    const step = steps.find((one) => one.run === 'bun scripts/check-pr-release-line.ts');
    expect(step?.if).toContain('!cancelled()');
    expect(steps[0]?.with?.['fetch-depth']).toBe(0);
    expect(workflow.on.pull_request.types).toContain('edited');
  });
});
