---
title: Upgrades & version pinning
description: How releases are cut, how image tags work, and the safe upgrade flow with rollback.
sidebar:
  order: 8
---

## Releases

Releases are cut by [release-please](https://github.com/googleapis/release-please)
watching `main`. Conventional commits drive the version bump:

| Commit prefix | Triggers | Effect (pre-1.0) |
|---|---|---|
| `feat:` | release | Minor bump (`0.X.0`) — `bump-minor-pre-major: true`. |
| `fix:` | release | Patch bump. |
| `docs:`, `refactor:`, `chore:` | none | No release. |
| `feat!:` or `BREAKING CHANGE:` footer | release | Minor bump pre-1.0, major bump post-1.0. |

When release-please opens its release PR and it merges, a semver tag
is created (`v0.7.2`). Release-please explicitly dispatches
`docker-publish.yml` at that tag to publish `:0.7.2`, `:0.7`, `:0`
and `:latest`. A tag push can also trigger publication.

## Image tags

| Tag | What it points at |
|---|---|
| `:latest` | The most recent published semver release. This alias moves. |
| `:1.2.3` | A specific semver release. The safe production default. |
| `:1.2` | Tracks the most recent patch within minor `1.2.x`. |
| `:1` | Tracks the most recent minor within major `1.x.x`. |

## The safe upgrade flow

Use a maintenance window. Every API and worker sharing the database must stop
before migration, including replicas outside this Compose project. A read-only
frontend does not stop background writers. Leave Postgres, Redis and storage
running. Never remove data volumes during an upgrade.

1. **Read the release notes and pin one published version.** Save the same
   `SCANI_IMAGE_TAG` in `.env`, then export it for every command below:

   ```sh
   export SCANI_IMAGE_TAG=0.58.3  # choose a published release
   docker compose -f docker-compose.prod.yml --profile migrate pull api worker data-provider frontend-app migrate
   ```

   This includes `scani/api`, `scani/worker`, `scani/data-provider`,
   `scani/frontend-app` and `scani/migrate`.
   Record image digests and keep the previous version and configuration.
   Semver tags are the production default; mutable aliases can change between pulls.

2. **Drain traffic and jobs, stop all old application processes, then back up.**
   Disable external traffic and any other deployment that could restart old replicas.
   For this Compose project:

   ```sh
   docker compose -f docker-compose.prod.yml stop --timeout 60 frontend-app api worker data-provider
   running=$(docker compose -f docker-compose.prod.yml ps --status running --quiet frontend-app api worker data-provider) || exit 1
   [ -z "$running" ] || { echo "Application services are still running" >&2; exit 1; }
   ```

   Verify other replicas separately. With all writers stopped, take the final full
   Postgres snapshot. For the bundled database and default database/user names:

   ```sh
   umask 077
   docker compose -f docker-compose.prod.yml exec -T postgres \
     pg_dump -U scani -d scani --format=custom --no-owner > scani-before-upgrade.dump
   cp -p .env .env.before-upgrade
   ```

   Require a successful dump and verify it with `pg_restore --list` before continuing.
   Managed databases can use their verified snapshot procedure instead. Preserve
   encryption material and storage backups. See [Backup & restore](/self-hosting/tier1/backup-restore/).

3. **Apply migrations with the pinned image while old services stay stopped.**

   ```sh
   docker compose -f docker-compose.prod.yml --profile migrate run --rm migrate
   ```

   Require exit code 0. If stop, backup or migration fails, halt the upgrade.
   Keep maintenance enabled and application services stopped. Inspect the error;
   do not start the old images against a partly upgraded database.

4. **Start matching new services and verify them before reopening traffic.**

   ```sh
   docker compose -f docker-compose.prod.yml up -d --wait --wait-timeout 180 --no-deps frontend-app api worker data-provider
   curl --fail http://localhost:8080/api/readyz
   curl --fail http://localhost:8080/version.json
   docker compose -f docker-compose.prod.yml logs --tail 100 api worker
   ```

   Adapt the local port to your configuration. Require API readiness, the expected
   release/commit, and the new worker's queue registration. Exercise a legacy undo,
   an account read and a supported sync before ending maintenance. Old API or worker
   replicas must not rejoin. Nginx `/healthz` alone does not prove application readiness.

5. **If rerunning the installer, confirm the same maintenance prerequisites.**
   The installer uses the pin in `.env`. An exported override must match that pin.
   Existing installations require a full semver pin and this explicit attestation:

   ```sh
   SCANI_UPGRADE_BACKUP_CONFIRMED=1 bash scripts/self-host.sh
   ```

   Use the current installer from your chosen release, or download it into the
   install directory before running it. The confirmation means you already drained
   all replicas and saved the final snapshot. It does not create or validate a backup.
   Data services must remain available. The installer repeats local stop/verification
   before migration. It starts missing data services without recreating existing
   containers, then starts matching application services. A failed migration leaves
   those services stopped; success waits for new service health.

   `SCANI_SKIP_UP=1` prepares configuration only. If no data services or application
   writers have ever run, keep `.env`, save a published full semver pin, and use the
   [manual first-boot steps](/self-hosting/tier1/production/#doing-it-by-hand).
   The backup confirmation is not a first-boot switch. If state is uncertain,
   establish it before proceeding.

## Rollback

Prefer a compatible forward fix after schema changes. **An additive migration does
not guarantee old binaries can use the new database.** Image-only rollback is unsafe
for the quote journal and category changes below.

To downgrade, enter maintenance and stop every application writer. Restore the
verified pre-upgrade database snapshot with its matching old images and configuration.
Account for writes after that snapshot before restoring it. Rehearse the restore in
an isolated database first. Keep traffic disabled until the matching stack passes
readiness and data checks. Never treat a portable account export as a schema downgrade.

## What CI establishes

CI runs migration and application tests. A clean migration test does not establish
mixed-version fleet compatibility. The maintenance barrier above remains required.
`docker-publish.yml` publishes five multi-arch images from version tags; PR and
branch-dispatch builds are amd64 smoke checks without publication.

## Notes for specific versions

### 0.58.3

Nothing to prepare from 0.58.2: no migration, no new environment variable and no
new key. The backup format stays 5.

**Undoing an answer and giving it again leads back to the same balance.** Until now
the amount could be added twice or lost when you typed a balance, or another
transfer arrived, between the answer and its undo. Scani now notes what an undo
took out, and the next answer about the same payment puts in exactly that. An
answer you undid before this version has no such note and is answered again as
before, and a balance that is wrong already is not corrected: check the accounts
where you undid an answer and gave it again.

**An import holds its whole account while it runs.** An edit of any holding in that
account waits until the import ends. If the wait is too long, the edit is answered
"timed out" but can still be saved when the import ends. Look at the balance before
you enter it again.

### 0.58.2

Nothing to prepare from 0.58.1: no migration, no new environment variable and no
new key. The backup format stays 5.

**Uploading a broker's file again.** A Trading 212 file that an older version
imported with columns you chose by hand can now be uploaded again without counting
its cash twice. If you once answered that a payment in a Trade Republic or Trading
212 file moved to another of your accounts, and it paid for a trade, the new upload
takes that amount out of the other account again and names the account. A balance
you typed there after the answer stays, and the import asks you to check it.

**One case stays open.** If you already uploaded such a Trade Republic file again
with 0.58.1, the amount stays in the other account, and a further upload neither
finds it nor warns. Check the balance of each account you gave in such an answer.

**Changing an answer takes its amount off too.** If you answered that a transfer
went to another of your accounts, and Scani opened a new holding there for it,
taking that answer back removes the holding. If other money has arrived in that
holding since, the holding stays. Until now it also kept the amount of the answer
you took back; now that amount comes off. A balance you typed there after the
answer stays as you typed it. Answers you took back before this version are not
corrected: check the balance of those accounts.

**Trade Republic: shares and money in one row.** Some corporate actions, such as a
redemption, carry both. 0.58.1 and earlier could leave the money out. It is added
the next time you upload a file that contains them, to the same account. For a
delivery of shares that states an amount, the file does not say whether the money
was paid, so Scani imports the shares, does not add the amount to your cash, and
says so after the upload. Check your cash there.

### 0.58.1

Nothing to prepare from 0.58.0: no migration, no new environment variable and no
new key. Follow the safe upgrade flow above; the migrate step finds nothing to do.
The backup format stays 5.

**Trade Republic files imported before 0.57.0.** Older versions read only the cash
in such a file. Uploading the same file again with 0.57.0 or 0.58.0 added the
shares, but counted the cash a second time. If you have not uploaded it again yet,
upgrade to 0.58.1 first. Then upload the file to the same account: Scani recognises
the rows it already has and adds only what is missing.

If you already uploaded such a file again with 0.57.0 or 0.58.0, 0.58.1 does not
remove the second copy of the cash, and there is no undo for a single file. After
the upgrade, delete that account in Scani, add it again and upload its files once.
Deleting an account removes everything in it, also what you entered or answered by
hand, and the files do not bring that back. Take a backup first. Accounts whose
Trade Republic files were only ever imported with 0.57.0 or later do not have this
second copy.

**Two cases 0.58.1 does not cover.** If you once answered that a payment in such a
file moved to another of your accounts, and it really paid for a trade, the amount
stays in that other account after the new upload: check it there. And do not upload
a Trading 212 file again if a version before 0.57.0 imported it with columns you
chose by hand, because its cash would be counted twice.

### 0.58.0

Nothing to prepare from 0.57.0: no migration, no new environment variable and no
new key. Follow the safe upgrade flow above; the migrate step finds nothing to do.
The backup format stays 5.

**New outbound host.** The worker now looks up shares that a broker's CSV names
by their ISIN at `api.openfigi.com`, without a key, and then at Yahoo Finance. If
your install restricts outbound traffic, allow `api.openfigi.com`. Without it such
a share keeps its count and has no price, as in 0.57.0. See
[how a share known only by its ISIN is priced](/concepts/pricing/#how-a-share-known-only-by-its-isin-is-priced).

### 0.57.0

**Stop every old API and worker before you migrate from 0.56.0.** Two migrations
run: `20261126010000_monthly_category_budgets_compatibility` adds a generated
column to `transaction_categories` and a new budget table, and
`20261211102323_monthly_category_budget_rollover` adds one setting to that table.
They keep existing rows. The first waits at most 5 seconds for a lock and then
fails without a change, which is one more reason to stop the old services first.

Upgrade the API and the worker together, from 0.56.0 straight to 0.57.0. The
separate stages described under "Monthly-budget compatibility boundary" and
"Incoming-carry compatibility A" are for installations that run the builds in
between. With every old process stopped, you need none of them.

New account exports use **backup format 5**. 0.57.0 also restores formats 1 to 4.
Version 0.56.0 refuses format 5, so upgrade the destination of a restore first.
To go back to 0.56.0, restore the full Postgres snapshot you took before the
upgrade.

### 0.56.0

**Coordinated downtime is required when upgrading from 0.55.6.** The nullable
`holdings.value_quote` column changes journal row images. Old API undo can falsely
refuse or try restoring a calculator-owned quote after DDL. The new API handles
historical images, but it must replace the old API before traffic resumes.

Category rules add definitions and retained preview/apply/undo history. New API and
erasure workers share an owner lock and a complete erasure manifest. Old workers
lack both and can leave rule history behind or fail on category references. Replace
all old workers before enabling new category writes. A journal-only bridge does not
make a rolling upgrade safe.

All new account exports use **backup format 3**, including accounts without saved
rules. Definitions are included; preview/apply/undo history remains instance-local.
New readers accept older formats. Old readers safely refuse format 3, so upgrade a
restore destination first. Keep a full pre-upgrade Postgres snapshot for downgrade.

### 0.53.0

**New outbound host.** Exchange rates are now read from
`api.frankfurter.dev`; the old `api.frankfurter.app` only redirects there. If
your install restricts outbound traffic, allow `api.frankfurter.dev` before
upgrading. No new key and no new environment variable.

**A migration can stop this upgrade, and it changes nothing when it does.**
`20261004084212` adds a check that every stored price in `token_prices` is a
positive number in plain decimal notation. If any stored row is zero,
negative or written another way, the migrate step (step 3) fails with
`23514` naming `token_prices_price_positive_decimal_chk`. Nothing is applied
and the new version does not start. Check before you upgrade; the answer
must be `0`:

```sh
docker compose -f docker-compose.prod.yml exec -T postgres psql -U scani -d scani -c "
  SELECT count(*) FROM token_prices
   WHERE NOT (CASE WHEN price ~ '^[0-9]{1,64}(\.[0-9]{1,64})?([eE][-+]?[0-9]{1,3})?\$'
                   THEN price::numeric > 0 ELSE false END);"
```

If it is not `0`, back the table up first, then delete those rows. Scani
already ignores a price that is not positive, so nothing reads them:

```sh
docker compose -f docker-compose.prod.yml exec -T postgres \
  pg_dump -U scani --format=custom --no-owner --table=token_prices scani \
  > token_prices-before-0.53.0.dump

docker compose -f docker-compose.prod.yml exec -T postgres psql -U scani -d scani -c "
  DELETE FROM token_prices
   WHERE NOT (CASE WHEN price ~ '^[0-9]{1,64}(\.[0-9]{1,64})?([eE][-+]?[0-9]{1,3})?\$'
                   THEN price::numeric > 0 ELSE false END);"
```

Then run the check again and continue from step 3.

## See also

- [Backup & restore](/self-hosting/tier1/backup-restore/)
- [Release flow](/contributing/release-flow/)
- [Production with docker-compose](/self-hosting/tier1/production/)


## Monthly-budget compatibility boundary

These are the original monthly-budget stages. They precede incoming-carry A below.
Their zero-budget bridge prerequisite does not apply to a populated installation
upgrading to incoming-carry compatibility.

The additive migration `20261126010000_monthly_category_budgets_compatibility`
introduces budget storage and protects root categories with a native foreign key.
Compatibility build A exports and erases budgets, but provides no budget setter,
copy action or UI. It explicitly refuses every portable import containing budget
rows before catalog resolution or target writes. Keep those files for a later
build that supports budget imports; never discard their budget rows.

Portable exports use format 4, including exports with zero budgets. Compatibility
build A reads formats 1, 2 and 3 without fabricating budgets. Older readers refuse
format 4. An export reads its catalog and account rows in one read-only,
repeatable-read snapshot; metadata publication follows the snapshot's release.
Full Postgres backups continue to include the budget table.

Before using this compatibility bridge, verify that the budget table contains no
rows. Unexpected existing rows require maintenance with compatible backup and
erasure binaries. Never place legacy writers over populated budget storage.
Use the stopped-writer procedure above, retain the full snapshot and pin all
restarted services and direct runners to the matching compatible artifact.
Queued jobs keep their original IDs. Verify old worker processes and active
backup, restore and erasure executions have ended; a handed-back job message does
not prove process exit.

Feature build B below supplies budget-producing functionality. Enable it
only after every serving API, consuming worker and approved direct runner meets
this compatibility floor. Users skipping the bridge can upgrade under the same
full maintenance procedure with every old writer stopped.

Once budgets exist, pre-compatibility backup and erasure binaries are unsafe
rollback targets. Retain a compatible build or use a forward fix. This bridge can
export and erase populated budgets, but still refuses their portable import.
Never delete budget rows to permit a downgrade. A database/image rollback needs
a matching, verified full backup and must account for changes since that backup.

### Feature build B

This build adds explicit monthly setters, copy-previous, comparison UI and opt-in
category cleanup. It restores validated format4 budget records atomically. Formats
1–3 remain supported without fabricated budgets; they cannot carry budget rows.

Complete the compatible worker upgrade before exposing budget restore. A bridge
worker can export and erase budgets safely, but truthfully refuses a budget-bearing
restore until replaced. Preserve queued job IDs during supported process replacement.

Use the maintenance procedure above when skipping the bridge. Restart every writer
and direct runner from the matching verified artifact. Once limits exist, retain the
budget-aware export/erasure floor. Never remove limits to permit a downgrade.


## Incoming-carry compatibility A

This is a separate rollout from the original monthly-budget bridge above.
The migration `20261211102323_monthly_category_budget_rollover` adds a non-null,
false-default setting to existing budget rows. It preserves populated bases and
their timestamps. Do not reapply the original bridge's zero-budget prerequisite.
Unexpected enabled rows before the compatible process floor is established hold
progression; preserve them for investigation instead of clearing data.

A exports portable format5 and restores validated false-setting format5 files.
It also restores format4 with every setting off. Formats1–3 retain their existing
no-budget rules. A refuses enabled-setting format5 restores before catalog or
target writes. It reads enabled settings truthfully, preserves omitted settings
on base edits, and permits explicit disable. No A setter, UI or restore can
produce an enabled setting.

Before admitting **any format5 producer**, replace every admitted restore consumer
and approved direct runner with A-or-newer artifacts. Verify actual artifacts,
handlers and process exits. Old backup, restore and erasure executions must have
ended. Keep queued IDs, payloads and states intact during supported consumer
replacement. A refused restore is terminal; retrying it is not a version transition.
Use the existing maintenance procedure when that process floor cannot be established.
Retain the A-or-newer schema and migration rollback floor.

### Producer B and role-specific rollback

Producer B enables absolute settings and validated true-bearing format5 restores.
Its rollout remains separate from source availability. Before allowing any true
setter or restore input, replace or exclude **every A restore executor**: worker
replicas, consumer hosts, approved direct runners, and their rollback, restart,
scale-out and autostart sources. All admitted restore executors must have verified
B-capable dependency closures and handlers. One healthy B worker is insufficient.
End old executions before compatible B consumption. Preserve pending jobs and
verify true restoration plus its normal history follow-up on B.

An API-only rollback to A can preserve enabled rows and omitted settings, while
B restore consumers stay in place. An A worker rollback is not a supported
ordinary rollback after true producers are admitted. Downloaded enabled backups
can outlive their source rows, so zero enabled rows do not establish an A restore
floor. Unknown consumer coverage holds B. Never clear settings, downgrade files,
purge or replay queued work to make a rollback appear compatible.
