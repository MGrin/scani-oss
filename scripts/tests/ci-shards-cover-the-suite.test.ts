import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * The mirror's CI splits its two long suites over a job matrix. A shard that
 * is missing from the matrix is a part of the suite nobody runs, under a green
 * check, so the matrix must be exactly 1..N and N must be the matrix's length.
 *
 * `ci.yml` differs between the two checkouts. Where Buildkite is CI, its own
 * report step reconciles the shards and this `ci.yml` is not the gate.
 */

const ROOT = new URL('../../', import.meta.url).pathname;
const TRACKED = spawnSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).stdout.split('\n');
const ACTIONS_IS_CI = !TRACKED.some(
  (f) =>
    /^docs\/ci\/[^/]+\.pipeline\.yml$/.test(f) ||
    /^infra\/buildkite\/pipelines\/[^/]+\.yml$/.test(f)
);

type Job = {
  needs?: string | string[];
  strategy?: { matrix?: Record<string, unknown> };
  steps?: { run?: string }[];
};
const JOBS =
  (
    Bun.YAML.parse(readFileSync(`${ROOT}.github/workflows/ci.yml`, 'utf8')) as {
      jobs?: Record<string, Job>;
    }
  ).jobs ?? {};

const SUITES = [
  { suite: 'the bun suite', runs: /\bbun run test(?!:)/ },
  { suite: 'the Playwright suite', runs: /\bbun run test:e2e(?!:)/ },
];

describe('ci.yml runs every shard of a split suite', () => {
  test('the workflow parses', () => {
    expect(Object.keys(JOBS).length).toBeGreaterThan(0);
  });

  if (ACTIONS_IS_CI) {
    for (const { suite, runs } of SUITES) {
      test(`${suite}: shards 1..N, divided by the matrix's own length, read by CI Success`, () => {
        const found = Object.entries(JOBS).filter(([, job]) =>
          job.steps?.some((s) => runs.test(s.run ?? ''))
        );
        expect(found.length).toBe(1);
        const [id, job] = found[0] as [string, Job];
        const matrix = job.strategy?.matrix ?? {};
        const shards = matrix.shard as number[];
        expect(Object.keys(matrix)).toEqual(['shard']);
        expect(shards).toEqual(shards.map((_, i) => i + 1));
        expect(shards.length).toBeGreaterThan(0);
        const run = job.steps?.find((s) => runs.test(s.run ?? ''))?.run ?? '';
        expect(run).toMatch(
          / --shard=\$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\}\s*$/
        );
        expect(JOBS['ci-success']?.needs).toContain(id);
      });
    }
  }
});
