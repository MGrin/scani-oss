import { describe, expect, test } from 'bun:test';

const SOURCE = await Bun.file(
  new URL('../../.github/workflows/release-notes.yml', import.meta.url)
).text();
const SHA = 'a'.repeat(40);
const REPO = 'MGrin/scani-oss';
const VERDICT = 'Release notes cover every releasable commit';
const GUARD =
  "needs.target.outputs.mode == 'check' && (github.event_name == 'workflow_run' || github.event_name == 'workflow_dispatch')";
const TARGET_NAME = `\${{ github.event_name == 'pull_request' && 'Release notes applicability' || 'Find the release commit to check' }}`;

type Step = {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string | boolean | number>;
  env?: Record<string, string>;
};
type Job = {
  name: string;
  if?: string;
  needs?: string;
  permissions?: Record<string, string>;
  steps: Step[];
};
type Workflow = {
  name: string;
  on: Record<string, { types?: string[]; workflows?: string[]; inputs?: Record<string, unknown> }>;
  permissions: Record<string, string>;
  concurrency: { group: string; 'cancel-in-progress': boolean };
  jobs: Record<string, Job>;
};

function workflow(): Workflow {
  return Bun.YAML.parse(SOURCE) as Workflow;
}

function job(value: Workflow, id: string): Job {
  const result = value.jobs[id];
  if (!result) throw new Error(`Missing release-notes job: ${id}`);
  return result;
}

function step(value: Workflow, jobId: string, predicate: (entry: Step) => boolean): Step {
  const matches = job(value, jobId).steps.filter(predicate);
  if (matches.length !== 1) throw new Error(`Expected one ${jobId} step; found ${matches.length}`);
  return matches[0] as Step;
}

function script(entry: Step): string {
  const result = entry.with?.script;
  if (typeof result !== 'string' || !result.trim())
    throw new Error('Missing inline workflow script');
  return result;
}

function boundaries(value: Workflow): string[] {
  const findings: string[] = [];
  if (value.name !== 'Release notes') findings.push('workflow identity');
  if (!value.on.pull_request || value.on.pull_request_target) findings.push('PR trigger');
  if (Object.values(value.permissions).includes('write')) findings.push('global write');
  const target = job(value, 'target');
  const check = job(value, 'check');
  if (target.if !== undefined) findings.push('resolver gate');
  if (target.name !== TARGET_NAME) findings.push('applicability name');
  if (check.name !== VERDICT) findings.push('measured name');
  if (check.if !== GUARD) findings.push('comparison gate');
  let executableSteps = 0;
  for (const [id, entry] of Object.entries(value.jobs)) {
    if (
      Object.values(entry.permissions ?? {}).includes('write') &&
      (id !== 'check' || entry.if !== GUARD)
    ) {
      findings.push(`${id} write gate`);
    }
    for (const item of entry.steps) {
      if (item.run || item.uses?.startsWith('actions/checkout') || item.uses?.startsWith('./')) {
        executableSteps++;
        if (id !== 'check' || item.if !== GUARD) findings.push(`${id} executable guard`);
      }
    }
  }
  if (executableSteps < 3) findings.push('missing execution controls');
  return findings;
}

async function execute(code: string, github: unknown, context: unknown, core: unknown) {
  const run = new Function('github', 'context', 'core', `return (async () => {\n${code}\n})();`);
  await run(github, context, core);
}

type Pull = {
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  html_url: string;
};
function release(repo = REPO, sha = SHA): Pull {
  return {
    head: { ref: 'release-please--branches--main', sha, repo: { full_name: repo } },
    html_url: 'https://example.test/release',
  };
}

type TargetOptions = {
  event?: string;
  ref?: string;
  fork?: boolean;
  missingHead?: boolean;
  pulls?: Pull[];
  dispatched?: string;
  unresolved?: boolean;
  upstream?: string;
};
async function resolve(options: TargetOptions = {}, value = workflow()) {
  const outputs: Record<string, string> = {};
  const failures: string[] = [];
  const calls: string[] = [];
  const messages: string[] = [];
  let summaryText = '';
  let summaries = 0;
  type Summary = { addRaw: (text: string) => Summary; write: () => Promise<void> };
  const summary: Summary = {
    addRaw(text) {
      summaryText += text;
      return summary;
    },
    async write() {
      summaries++;
    },
  };
  const github = {
    rest: {
      pulls: {
        async list() {
          calls.push('pulls.list');
          return { data: options.pulls ?? [] };
        },
      },
      repos: {
        async getCommit(input: { ref: string }) {
          calls.push(`getCommit:${input.ref}`);
          if (options.unresolved) throw new Error('synthetic unresolved ref');
          return { data: { sha: SHA } };
        },
        async createCommitStatus() {
          calls.push('createCommitStatus');
          throw new Error('Unexpected PR status write');
        },
      },
    },
  };
  const context = {
    eventName: options.event ?? 'workflow_run',
    repo: { owner: 'MGrin', repo: 'scani-oss' },
    payload: {
      pull_request: {
        head: options.missingHead
          ? undefined
          : {
              ref: options.ref ?? 'feature/example',
              sha: SHA,
              repo: { full_name: options.fork ? 'contributor/scani-oss' : REPO },
            },
      },
      inputs: { head: options.dispatched ?? '' },
      workflow_run: { conclusion: options.upstream ?? 'success' },
    },
  };
  const core = {
    info: (message: string) => messages.push(message),
    setOutput: (key: string, val: string) => {
      outputs[key] = val;
    },
    setFailed: (message: string) => failures.push(message),
    summary,
  };
  await execute(
    script(step(value, 'target', (entry) => entry.id === 'target')),
    github,
    context,
    core
  );
  return { outputs, failures, calls, messages, summaryText, summaries };
}

type Status = { state: string; context: string; description: string; sha: string };
async function report(
  rc: string,
  code = script(
    step(workflow(), 'check', (entry) => entry.name === 'Report the verdict onto the head commit')
  )
) {
  const statuses: Status[] = [];
  const prepared = code
    .replaceAll(`\${{ steps.check.outputs.rc }}`, rc)
    .replaceAll(`\${{ needs.target.outputs.sha }}`, SHA);
  await execute(
    prepared,
    {
      rest: {
        repos: {
          async createCommitStatus(status: Status) {
            statuses.push(status);
          },
        },
      },
    },
    { repo: { owner: 'MGrin', repo: 'scani-oss' }, serverUrl: 'https://github.com', runId: 1 },
    {}
  );
  return statuses;
}

function verdictFindings(statuses: Status[], rc: string): string[] {
  const status = statuses[0];
  if (statuses.length !== 1 || !status) return ['missing unique verdict'];
  const findings: string[] = [];
  if (status.state !== (rc === '0' ? 'success' : 'failure')) findings.push('unmeasured success');
  if (status.context !== VERDICT || status.sha !== SHA) findings.push('verdict attribution');
  if ((rc === '' || rc === '3') && !status.description.startsWith('BLIND'))
    findings.push('blindness hidden');
  return findings;
}

describe('release-notes event and permission boundaries', () => {
  test('PR applicability stays read-only and separate from the measured comparison', () => {
    const value = workflow();
    expect(boundaries(value)).toEqual([]);
    expect(Object.keys(value.jobs).sort()).toEqual(['check', 'target']);
    expect(value.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(job(value, 'target').permissions).toBeUndefined();
    expect(job(value, 'check').permissions).toEqual({ contents: 'read', statuses: 'write' });
    expect(job(value, 'check').needs).toBe('target');
    expect(value.on.pull_request?.types).toEqual(['opened', 'reopened', 'synchronize']);
  });

  for (const [name, mutate, finding] of [
    [
      'success-only resolver gate',
      (w: Workflow) => {
        job(w, 'target').if = "github.event.workflow_run.conclusion == 'success'";
      },
      'resolver gate',
    ],
    [
      'privileged trigger',
      (w: Workflow) => {
        w.on.pull_request_target = {};
      },
      'PR trigger',
    ],
    [
      'global write token',
      (w: Workflow) => {
        w.permissions.statuses = 'write';
      },
      'global write',
    ],
    [
      'PR write job',
      (w: Workflow) => {
        job(w, 'target').permissions = { statuses: 'write' };
      },
      'target write gate',
    ],
    [
      'applicability wears the verdict',
      (w: Workflow) => {
        job(w, 'target').name = VERDICT;
      },
      'applicability name',
    ],
    [
      'unguarded write job',
      (w: Workflow) => {
        job(w, 'check').if = undefined;
      },
      'check write gate',
    ],
    [
      'unguarded checkout',
      (w: Workflow) => {
        step(w, 'check', (s) => !!s.uses?.startsWith('actions/checkout')).if = undefined;
      },
      'check executable guard',
    ],
    [
      'PR repository execution',
      (w: Workflow) => {
        job(w, 'target').steps.push({ run: 'echo synthetic' });
      },
      'target executable guard',
    ],
  ] as const) {
    test(`mutation detects ${name}`, () => {
      const value = workflow();
      mutate(value);
      expect(boundaries(value)).toContain(finding);
    });
  }
});

describe('actual resolver script: applicability is not a coverage verdict', () => {
  for (const fork of [false, true]) {
    for (const ref of ['feature/example', 'release-please--branches--main']) {
      test(`${fork ? 'fork' : 'same-repo'} ${ref} returns before any API call`, async () => {
        const result = await resolve({ event: 'pull_request', ref, fork });
        expect(result.outputs).toEqual({ mode: 'silent' });
        expect(result.calls).toEqual([]);
        expect(result.failures).toEqual([]);
        expect(result.summaries).toBe(1);
        expect(result.summaryText).toContain(
          ref.startsWith('release-please--') ? 'Release Please' : 'not applicable'
        );
      });
    }
  }

  test('missing PR identity fails instead of guessing non-applicability', async () => {
    const result = await resolve({ event: 'pull_request', missingHead: true });
    expect(result.failures).toHaveLength(1);
    expect(result.calls).toEqual([]);
    expect(result.outputs.mode).not.toBe('check');
  });

  test('an unsupported event cannot resolve a privileged comparison', async () => {
    const result = await resolve({ event: 'pull_request_target', pulls: [release()] });
    expect(result.failures).toHaveLength(1);
    expect(result.calls).toEqual([]);
    expect(result.outputs.mode).not.toBe('check');
  });

  test('mutation catches an ordinary status write in the actual resolver', async () => {
    const value = workflow();
    const entry = step(value, 'target', (item) => item.id === 'target');
    entry.with = {
      ...entry.with,
      script: `await github.rest.repos.createCommitStatus({state:'success'});\n${script(entry)}`,
    };
    await expect(resolve({ event: 'pull_request' }, value)).rejects.toThrow(
      'Unexpected PR status write'
    );
  });
});

describe('actual resolver script: preserve substantive release selection', () => {
  for (const upstream of ['success', 'failure']) {
    test(`completed Release Please ${upstream} still selects a real comparison`, async () => {
      const result = await resolve({
        upstream,
        pulls: [
          release('contributor/scani-oss'),
          { ...release(), head: { ...release().head, ref: 'feature/example' } },
          release(),
        ],
      });
      expect(result.outputs).toEqual({ mode: 'check', sha: SHA });
      expect(result.failures).toEqual([]);
      expect(result.calls).toEqual(['pulls.list']);
      expect(result.messages.join('\n')).toContain(
        'open pull requests: 3; release pull requests: 1'
      );
    });
  }
  test('zero release candidates remain silent', async () => {
    const result = await resolve({ pulls: [release('contributor/scani-oss')] });
    expect(result.outputs).toEqual({ mode: 'silent' });
    expect(result.failures).toEqual([]);
  });
  test('multiple release candidates fail resolution', async () => {
    const result = await resolve({ pulls: [release(), release(REPO, 'b'.repeat(40))] });
    expect(result.failures).toHaveLength(1);
    expect(result.outputs.mode).not.toBe('check');
  });
  for (const dispatched of [SHA.slice(0, 9), 'synthetic-release-ref']) {
    test(`dispatch resolves ${dispatched} before selecting its full SHA`, async () => {
      const result = await resolve({ event: 'workflow_dispatch', dispatched });
      expect(result.calls).toEqual([`getCommit:${dispatched}`]);
      expect(result.outputs).toEqual({ mode: 'check', sha: SHA });
    });
  }
  test('unresolved dispatch fails instead of selecting a target', async () => {
    const result = await resolve({
      event: 'workflow_dispatch',
      dispatched: 'missing',
      unresolved: true,
    });
    expect(result.failures).toHaveLength(1);
    expect(result.outputs.mode).not.toBe('check');
  });
  test('empty dispatch input still searches the same-repository release candidate', async () => {
    const result = await resolve({ event: 'workflow_dispatch', pulls: [release()] });
    expect(result.calls).toEqual(['pulls.list']);
    expect(result.outputs).toEqual({ mode: 'check', sha: SHA });
  });
});

describe('actual reporter script: only measured rc0 is success', () => {
  for (const rc of ['0', '1', '3', '4', '', '2']) {
    test(`rc ${rc || 'missing'} retains its measured or blind result`, async () => {
      const result = await report(rc);
      expect(verdictFindings(result, rc)).toEqual([]);
      if (rc === '1') expect(result[0]?.description).toContain('has no entry');
      if (rc === '4') expect(result[0]?.description).toContain('pushed onto the release branch');
    });
  }
  test('mutation detects BLIND mapped to success', async () => {
    const original = script(
      step(workflow(), 'check', (entry) => entry.name === 'Report the verdict onto the head commit')
    );
    const mutated = original.replace(
      "const state = rc === '0' ? 'success' : 'failure';",
      "const state = rc === '0' || rc === '3' ? 'success' : 'failure';"
    );
    expect(mutated).not.toBe(original);
    expect(verdictFindings(await report('3', mutated), '3')).toContain('unmeasured success');
  });
});

describe('release-chain and checker invariants', () => {
  test('all completed Release Please runs trigger, without a success-only conclusion gate', async () => {
    const value = workflow();
    expect(value.on.workflow_run?.types).toEqual(['completed']);
    expect(value.on.workflow_run?.workflows).toEqual(['Release Please']);
    expect(SOURCE).not.toMatch(/workflow_run\.conclusion\s*==\s*'success'/);
    const upstream = Bun.file(
      new URL('../../.github/workflows/release-please.yml', import.meta.url)
    );
    if (await upstream.exists()) {
      expect(/^name:\s*(.+)$/m.exec(await upstream.text())?.[1]?.trim()).toBe('Release Please');
    } else {
      expect(
        await Bun.file(new URL('../../release-please-config.json', import.meta.url)).exists()
      ).toBe(false);
    }
  });
  test('dispatch remains available for a real release-head control', () => {
    expect(workflow().on.workflow_dispatch?.inputs?.head).toBeDefined();
  });
  test('concurrency isolates PRs and retains the release-chain fallback', () => {
    expect(workflow().concurrency).toEqual({
      group: `release-notes-\${{ github.event.pull_request.number || 'release-chain' }}`,
      'cancel-in-progress': false,
    });
  });
  test('checkout keeps the resolved release commit, complete history and tags', () => {
    const checkout = step(
      workflow(),
      'check',
      (entry) => !!entry.uses?.startsWith('actions/checkout')
    );
    expect(checkout.with).toEqual({
      ref: `\${{ needs.target.outputs.sha }}`,
      'fetch-depth': 0,
      'fetch-tags': true,
    });
  });
  test('the checker preserves pipeline status, authenticated settings and always-reported verdicts', () => {
    const value = workflow();
    const check = step(value, 'check', (entry) => entry.id === 'check');
    expect(check.run).toContain('bun scripts/check-release-notes.ts --head "$TARGET_SHA"');
    expect(check.run).toContain(`rc=\${PIPESTATUS[0]}`);
    expect(check.run).toContain('exit "$rc"');
    expect(check.env).toEqual({
      TARGET_SHA: `\${{ needs.target.outputs.sha }}`,
      GITHUB_TOKEN: `\${{ github.token }}`,
    });
    expect(
      step(value, 'check', (entry) => entry.name === 'Report the verdict onto the head commit').if
    ).toBe('always()');
  });
});
