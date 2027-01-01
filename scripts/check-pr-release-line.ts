/**
 * A pull request that changes the product must bring its line for the release
 * notes, or say in its body why it needs none.
 *
 * release-please writes the notes, and picks the version number, from commits
 * named `feat:`, `fix:`, `perf:` or `revert:`. Any other subject is dropped
 * without an error. `check-release-notes.ts` compares the notes with the commits
 * that DO earn a line, so a pull request whose commits are all plain sentences
 * is invisible to it — and by then the commit is on `main` and cannot be
 * renamed. This is the same rule asked while it can still be fixed.
 *
 * It passes when one of these holds:
 *   - no product file changed (see `isProductFile`);
 *   - one commit of the pull request earns a line;
 *   - the body carries a commit-message override that earns a line;
 *   - the body says `Release note: none — <reason>`.
 *
 * It asks for ONE line, not one per commit: the follow-up commits of a pull
 * request need none. Whether that line describes the change well is for review.
 *
 * It runs as a step of the required `Title is not a changelog entry` job, not
 * under `CI Success`: that workflow does not run again when a body is edited, so
 * adding the reason would leave the old red in place, and removing it the old
 * green.
 *
 * To ask the question of a pull request that has landed:
 *
 *     PR_BODY='' bun scripts/check-pr-release-line.ts <merge commit>
 */

import { readOverride } from './check-pr-body.ts';
import { isReleasePleasePullRequest, releasePleaseRunsHere } from './check-pr-title.ts';
import { releasableSibling } from './check-release-notes.ts';

/** What reaches a user or a self-hoster: the apps, the packages, and how they are started. */
const SHIPPED =
  /^(?:apps\/backend\/|apps\/frontend\/app\/|packages\/|docker-compose[^/]*\.yml$|scripts\/(?:self-host\.sh|migrate\.ts)$)/;

/**
 * Files under those roots that change nothing for a user. Manifests are here so
 * that a dependency update needs no line; `bun.lock` and `patches/` are outside
 * the roots for the same reason.
 */
const NOT_PRODUCT =
  /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|dom)\.tsx?$|(?:^|\/)test-[^/]+\.ts$|\.md$|(?:^|\/)(?:package\.json|tsconfig[^/]*\.json|\.env\.example|\.gitkeep)$/;

export function isProductFile(path: string): boolean {
  return SHIPPED.test(path) && !NOT_PRODUCT.test(path);
}

const SAYS_NONE = /^[\s>*-]*release note:[\s*]*none\b(.*)$/im;
const SHORTEST_REASON = 10;

/** The reason given for bringing no line, '' when none was given, null when the body does not say so. */
export function readNoneReason(body: string): string | null {
  // The template explains this line in a comment, which must not count as saying it.
  const match = SAYS_NONE.exec(body.replace(/<!--[\s\S]*?(?:-->|$)/g, ''));
  if (!match) return null;
  return match[1]!.replace(/^[^\p{L}\p{N}]+/u, '').trim();
}

export interface PullRequest {
  files: readonly string[];
  subjects: readonly string[];
  body: string;
}

export type Verdict =
  | { ok: true; because: string }
  | { ok: false; because: 'no-line' | 'no-reason'; product: string[] };

export function judge({ files, subjects, body }: PullRequest): Verdict {
  const product = files.filter(isProductFile);
  if (product.length === 0) {
    return { ok: true, because: `none of the ${files.length} changed file(s) is product code` };
  }

  // An override replaces the message of EVERY commit, so the commits no longer count.
  const override = readOverride(body).message.split('\n')[0] ?? '';
  const line = releasableSibling(override ? [override] : subjects);
  if (line !== null) return { ok: true, because: `the release notes get: ${line}` };

  const reason = readNoneReason(body);
  if (reason === null) return { ok: false, because: 'no-line', product };
  if (reason.length < SHORTEST_REASON) return { ok: false, because: 'no-reason', product };
  return { ok: true, because: `the body says it needs no line: ${reason}` };
}

function refusal(verdict: Extract<Verdict, { ok: false }>, subjects: readonly string[]): string {
  const list = (items: readonly string[]) =>
    items
      .slice(0, 8)
      .map((item) => `    ${item}\n`)
      .join('') + (items.length > 8 ? `    … and ${items.length - 8} more\n` : '');
  const why =
    verdict.because === 'no-reason'
      ? `The body says "Release note: none" without a reason.`
      : `No commit of this pull request would be listed in the release notes.`;

  return (
    `check-pr-release-line: FAILED · exit 1 · ${why}\n\n` +
    `  product files changed:\n${list(verdict.product)}\n` +
    `  commits:\n${list(subjects)}\n` +
    `release-please reads only commits that start with feat:, fix:, perf: or revert:.\n` +
    `Do ONE of these:\n\n` +
    `  - name the change in a commit. Reword one, or add an empty one:\n` +
    `      git commit -s --allow-empty -m "fix(scope): what is better for the user"\n` +
    `  - if a user would not notice the change, write this line in the pull request's body:\n` +
    `      Release note: none — <the reason>\n\n` +
    `Leave the TITLE a plain sentence: a title with a prefix is listed twice.`
  );
}

function git(root: string, ...args: string[]): string[] {
  const run = Bun.spawnSync(['git', '-C', root, ...args]);
  if (run.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')}: ${run.stderr.toString().trim()}`);
  }
  return run.stdout
    .toString()
    .split(/[\0\n]/)
    .filter(Boolean);
}

if (import.meta.main) {
  const root = new URL('..', import.meta.url).pathname;
  if (!releasePleaseRunsHere(await Bun.file(`${root}release-please-config.json`).exists())) {
    console.log(
      'check-pr-release-line: no release-please-config.json here, so there are no release notes to fill — rule does not apply.'
    );
    process.exit(0);
  }

  const headRef = process.env.PR_HEAD_REF ?? '';
  if (isReleasePleasePullRequest(headRef, process.env.PR_SAME_REPO === 'true')) {
    console.log(`check-pr-release-line: exempt — ${headRef} is release-please's own release PR.`);
    process.exit(0);
  }

  // Empty is an ordinary body; unset means the workflow is wired wrong.
  const body = process.env.PR_BODY;
  if (body === undefined) {
    console.error('check-pr-release-line: PR_BODY is not set — refusing rather than guessing.');
    process.exit(2);
  }

  // In a `pull_request` run HEAD is the merge of the pull request into its base.
  // Reading both sides off it leaves out what the branch merged in from `main`.
  const merge = process.argv[2] ?? 'HEAD';
  let files: string[];
  let subjects: string[];
  try {
    files = git(root, 'diff', '--name-only', '--no-renames', '-z', `${merge}^1`, merge);
    subjects = git(
      root,
      'log',
      '--no-merges',
      '--reverse',
      '--format=%s',
      `${merge}^1..${merge}^2`
    );
  } catch (error) {
    console.error(
      `check-pr-release-line: BLIND · exit 3 · nothing was compared. ${merge} must be a merge commit with its history.\n${error}`
    );
    process.exit(3);
  }

  const verdict = judge({ files, subjects, body });
  if (!verdict.ok) {
    console.error(refusal(verdict, subjects));
    console.error(
      '::error::This pull request changes the product but has no line for the release notes. The log says how to add one.'
    );
    process.exit(1);
  }
  console.log(
    `check-pr-release-line: ok — ${verdict.because}\n  (${files.length} files, ${subjects.length} commits read)`
  );
}
