---
title: Release flow
description: How release-please cuts versions, how images get published, and what triggers what.
sidebar:
  order: 8
---

## The flow

```
PR merge (main) ──→ release-please opens / updates a release PR
                       │
                       │ (release PR merged)
                       ▼
                  semver git tag pushed (v0.7.2)
                       │
                       ▼
              docker-publish.yml workflow runs
                       │
                       ▼
        Multi-arch images pushed to Docker Hub:
          scani/api:0.7.2, :0.7, :0, :latest
          scani/worker:...
          scani/data-provider:...
          scani/frontend-app:...
```

## release-please

[`release-please`](https://github.com/googleapis/release-please) is a
GitHub Action that watches `main` for conventional-commit messages.
It maintains a "release PR" that accumulates the next version's
changelog and bumps the manifest.

| Commit prefix | Triggers release? | Bump |
|---|---|---|
| `feat:` | yes | minor |
| `fix:` | yes | patch |
| `feat!:` or `BREAKING CHANGE:` | yes | minor pre-1.0, major post-1.0 |
| `docs:`, `refactor:`, `chore:`, `test:`, `ci:` | no | — |

Configuration: `release-please-config.json`. Pre-1.0, the
`bump-minor-pre-major: true` setting promotes breaking changes to
minor bumps so the version number stays in the `0.x` series.

When the release PR merges, release-please pushes a git tag
(`v0.7.2`) which triggers the docker-publish workflow.

## PR titles are not changelog entries

Write pull-request titles as **plain sentences**. Keep the conventional prefix
on the **commits**, which is where release-please is meant to read it.

```
not   fix(redis): bound every Redis await on the api request path (SC-522)
but   Bound every Redis await on the api request path (SC-522)
```

Conventional-commit format is a contract about commits. A PR title is a human
label on a unit of review. Overloading one string with both jobs is what caused
this rule to be needed.

release-please walks the *full ancestry* of `main` rather than its first-parent
line — measured over the 0.15.0 window, 70 commits against 27 — so a merge
commit and every branch commit it landed are all read. GitHub writes the PR
title into the merge commit's message under all three title/message
combinations it permits, so a conventional title is read a second time and
attributed to the merge commit's sha. Every entry in the 0.15.0 release PR was
listed twice that way.

There is no release-please option for this — none of the config keys it reads
governs merge-commit reading — and no GitHub setting avoids it either:
`merge_commit_message: BLANK` is rejected with
`invalid_merge_commit_setting_combo` unless the title is also `PR_TITLE`, which
moves the title into the merge commit's subject rather than removing it.

So the rule is enforced in CI. `.github/workflows/pr-title.yml` runs
`scripts/check-pr-title.ts` on every title edit as well as on push, because a
title changed after CI goes green is the one the merge commit takes. That
script carries the measurement and, more usefully, the titles it *deliberately*
allows — `SC-522: …` and `feat!: …` both parse as conventional commits on their
own and neither can produce a duplicate, so tightening the check to a
conventional-commit parser would reject correct titles.

release-please's own release PR is exempt: its `chore(main): release X.Y.Z`
title is meant to reach the merge commit.

## Two ways a fix goes missing from the notes

Both were measured on the 0.16.0 release PR (SC-572), which listed two changes
out of four. Neither failure produces an error anywhere: release-please emits a
release PR, CI is green, and the missing fix is simply absent.

### A plain sentence in a *commit* subject

The rule above is about pull-request titles. It does not extend to commit
subjects, and applying it there is what removed a security fix from 0.16.0:

```
not   The self-hosted SPA sends no security headers at all (SC-561)
but   fix(self-host): serve the nine security headers the nginx image never sent (SC-561)
```

release-please logs `commit could not be parsed` at debug level and carries on.
A commit subject is the one string here that **must** be conventional; a PR
title is the one that must not be.

CI asks for it on the pull request, while the commit can still be renamed.
`scripts/check-pr-release-line.ts` fails a pull request that changes product
code when none of its commits starts with `feat:`, `fix:`, `perf:` or `revert:`.
Tests, docs, CI and dependency updates need no line. If the product changed but
no user would notice, say so in the pull request's body, on a line of its own:

```
Release note: none — <the reason>
```

### A commit committed before the last release but merged after it

release-please reads `main` through GitHub's GraphQL `history` connection,
which is ordered by **committer date descending**, and it stops walking at the
SHA of the last release. The walk is chronological, not topological — so a
branch cut before a release PR merged and merged after it sits *behind* the
stop SHA and is never reached.

Measured on 0.16.0:

| walk position | commit | committed |
|---|---|---|
| 8 | `5a006ab` — merge of #170 | 08:39:00Z |
| **9** | **`fc5847ba` — v0.15.0, the walk stops here** | **08:26:51Z** |
| 15 | `56b8628` — `fix(holdings): …` (SC-567) | 08:12:49Z |
| 16 | `d499666` — `fix(holdings): …` (SC-567) | 08:12:49Z |

Those two are ordinary `fix:` commits, on `main`, not reachable from the tag —
and release-please collected 8 commits and stopped. It is not a configuration
mistake: `bootstrap-sha` self-disables once a real tag exists, and no config
key widens the walk past a matched release SHA.

**The trigger is routine.** It fires whenever a release PR merges while another
pull request is open, which is most of the time.

### CI checks the release PR against the commit log

`.github/workflows/release-notes.yml` runs `scripts/check-release-notes.ts` on
every release PR. It differences two independently derived sides — the bullets
in the release PR's own `CHANGELOG.md`, and
`git log <previous tag>..<the commit the notes were generated from>` — and
fails naming every releasable commit that has no entry. Run it by hand against
any release commit:

```sh
bun scripts/check-release-notes.ts --head <release commit>
```

It has three verdicts, and the third is the one that matters:

```
check-release-notes: PASS   · exit 0 · 7 releasable commits …, 0 missing
check-release-notes: FAILED · exit 1 · 2 of 4 releasable commits … have no entry
check-release-notes: BLIND  · exit 3 · NO COMPARISON MADE — <why>
```

**Blind is not a pass.** No previous tag, no release commit at the head, a
changelog whose top section is some other version, or a window in which it
finds no releasable commit at all — each means the check could not look, and
each exits 3 rather than reporting clean. A release PR release-please has only
just opened is *not* blind: it has releasable commits and no bullets, which is
a shortfall of N and fails.

It catches the second failure above — the chronological walk — mechanically. It
does **not** fail on the first: a plain-sentence commit subject is *listed* as a
notice and never fails the run, because from the log alone it cannot be told
apart from work that a sibling commit already covers, which is exactly the
0.16.0 case (`483e269c` unparseable, the same fix listed under `050fbc63`).
Keep commit subjects conventional; nothing downstream can recover one that is
not.

The check is not in the `main-protection` ruleset's required contexts, so a red
run is visible on the release PR rather than blocking it.

**On a release pull request the verdict is the commit status, not the job.**
The run that does the comparison chains off Release Please and is not associated
with the pull request — measured, `pull_requests: 0` and `head_branch: main` —
so it reports by posting a commit status named `Release notes cover every
releasable commit`. The only run that attaches a *check* to a release PR is the
`pull_request_target` one, and that path deliberately compares nothing: the
`workflow_run` chain owns the release branch. It used to conclude success
anyway, so `gh pr checks` printed `pass` for a run that had compared nothing
(SC-1029). That job is now skipped instead, and shows as `skipping`.

So read the row that carries a description. A push to the release branch cannot
by itself verify a repair — re-run the comparison against a known commit:

```sh
gh workflow run release-notes.yml -f head=<full 40-char sha>
```

The sha must be the full forty characters: `actions/checkout` and the statuses
API both refuse an abbreviated one.

### Recovering a commit that is already merged

Put a `BEGIN_COMMIT_OVERRIDE` / `END_COMMIT_OVERRIDE` block in the body of the
merged pull request whose *merge commit* is still inside the walk.
release-please replaces that commit's message with the block's contents on
every run, so the correction survives regeneration — unlike an edit to
`CHANGELOG.md`, which release-please force-pushes over (SC-556).

The part that is easy to get wrong: the override applies to **every** commit
associated with that pull request, not only its merge commit. Measured on
SC-561, whose merge commit and branch commit were both inside the walk — one
override produced the same entry twice, which is the duplication SC-556 exists
to prevent. Where more than one of a PR's commits is in the walk, land the
entry as an empty commit instead, the same idiom as
[when you don't want a release](#when-you-dont-want-a-release):

```sh
git commit -s --allow-empty -m "fix(scope): what the change did (SC-000)"
```

## Image publish

`.github/workflows/docker-publish.yml` publishes five multi-arch images on
`v*` tag pushes or a `workflow_dispatch` at a version tag. Release-please
explicitly dispatches at its new tag because its token-created tag cannot
trigger another workflow. Tags are `:1.2.3`, `:1.2`, `:1`, and `:latest`.
`latest` means the most recent published release, not `main`.

PRs and branch dispatches build amd64 smoke checks without pushing images.
Main pushes do not publish images. Version-tag builds target both
`linux/amd64` and `linux/arm64`. Preserve published digests and source/version
labels when validating a release; mutable aliases are not immutable receipts.

Images published to Docker Hub under the `scani/` namespace:

- `scani/api`
- `scani/worker`
- `scani/data-provider`
- `scani/frontend-app`
- `scani/migrate`

The frontend image bakes `VITE_API_URL=/api` (a relative path) so
nginx can do the backend routing at runtime — no rebuild per
deployment.

## Conventional commit prefixes — the honest list

Use the prefix that *actually* describes the change. release-please
trusts it.

| Prefix | Use for | Examples |
|---|---|---|
| `feat:` | New user-visible feature. | Adding a Kraken adapter; adding the vaults dashboard. |
| `fix:` | Bug fix. | Wrong cost basis after a re-import; broken splash hero on mobile. |
| `refactor:` | Code change with no behaviour change. | Renaming a service; moving a helper. |
| `chore:` | Tooling, deps, CI, build. | Bumping Bun version; adding a CI step. |
| `docs:` | Docs-only change. | This entire docs site. |
| `test:` | Tests-only change. | Adding a regression test for a fixed bug. |
| `ci:` | CI / workflow changes. | New GitHub Actions job. |
| `perf:` | Performance improvement. | Two-query transfer matcher replacing N queries. |

`feat!:` / `fix!:` / `refactor!:` + `BREAKING CHANGE:` footer signal
a breaking change.

## DCO sign-off

Every commit needs a `Signed-off-by:` trailer — generated by
`git commit -s`. This is the Developer Certificate of Origin: you
certify you have the right to contribute the code under the
project's MIT license.

CI rejects PRs with unsigned commits.

## What to do when release-please opens a release PR

- **Check it against the commit log first.** A releasable commit can be
  missing from the notes with nothing anywhere reporting it — see
  [two ways a fix goes missing](#two-ways-a-fix-goes-missing-from-the-notes).
- **Don't merge it immediately.** Wait until CI is green and you've
  read the auto-generated changelog. The changelog is what users
  read when they upgrade — fix awkward wording before merging.
- **Don't add commits to the release PR.** release-please owns it
  and will rebase. If the changelog needs a fix, change the
  commit messages it draws from, not the release PR.
- **Don't merge the release PR while another release PR is open
  upstream.** release-please tracks state via labels; manually
  closing/reopening can desync.

## When you don't want a release

If you accidentally land a `feat:` commit that shouldn't trigger
a release (e.g. an internal-only change), follow up with an
empty commit:

```sh
git commit --allow-empty -m "chore: re-classify previous as internal"
```

…and edit the release PR's changelog entry to remove the spurious
feature. Awkward but rare.

## See also

- [How to contribute](/contributing/how-to/)
- [Upgrades & version pinning](/self-hosting/tier1/upgrades/)
- [Engineering conventions](/contributing/conventions/)
