import { expect, spyOn, test } from 'bun:test';
import { getDb } from '@scani/db';
import * as schema from '@scani/db/schema';
import { getTableColumns } from 'drizzle-orm';
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import { BackupRestorer } from '../../../src/services/backup/BackupRestorer';
import type { BackupRecord } from '../../../src/services/backup/BackupWriter';
import { BACKED_UP_TABLES, BACKUP_VERSION } from '../../../src/services/backup/backup-plan';
import { USER_DATA_TABLE_DISPOSITIONS } from '../../../src/use-cases/user-data-deletion-manifest';

const name = (t: PgTable) => getTableConfig(t).name;

test('format5 budgets belong to both data manifests, after categories on export and before on erasure', () => {
  expect(BACKUP_VERSION).toBe(5);
  const backup = BACKED_UP_TABLES.map((e) => name(e.table));
  const erase = USER_DATA_TABLE_DISPOSITIONS.map((e) => name(e.table));
  expect(backup).toContain('monthly_category_budgets');
  expect(backup.indexOf('monthly_category_budgets')).toBeGreaterThan(
    backup.indexOf('transaction_categories')
  );
  expect(erase).toContain('monthly_category_budgets');
  expect(erase.indexOf('monthly_category_budgets')).toBeLessThan(
    erase.indexOf('transaction_categories')
  );
});

test('root eligibility is a non-null native composite foreign key', () => {
  const table = (schema as unknown as Record<string, PgTable>).monthlyCategoryBudgets;
  expect(table).toBeDefined();
  const config = getTableConfig(table!);
  const columns = getTableColumns(table!);
  for (const key of ['userId', 'categoryId', 'requiresRoot', 'tokenId', 'month', 'limit'])
    expect(columns[key]?.notNull).toBe(true);
  const fk = config.foreignKeys.find(
    (f) => name(f.reference().foreignTable) === 'transaction_categories'
  );
  expect(fk?.reference().columns.map((c) => c.name)).toEqual([
    'category_id',
    'user_id',
    'requires_root',
  ]);
  expect(fk?.onDelete).toBe('restrict');
  expect(fk?.onUpdate).toBe('restrict');
});

for (const version of [1, 2, 3, 4]) {
  test(`B refuses a malformed budget-bearing format${version} before any database access`, async () => {
    const records: BackupRecord[] = [
      {
        type: 'header',
        format: 'scani-backup',
        version,
        exportedAt: '2026-11-25T00:00:00Z',
        notIncluded: [],
      },
      { type: 'row', table: 'monthly_category_budgets', row: { id: 'invalid-on-purpose' } },
      { type: 'end', records: 3, counts: { monthly_category_budgets: 1 } },
    ];
    await expect(
      new BackupRestorer().restore('no-database-user', async function* () {
        yield* records;
      })
    ).rejects.toMatchObject({ reason: version < 4 ? 'budgets-not-supported' : 'invalid-budget' });
  });
}

for (const version of [0, -1, 1.5, Number.NaN]) {
  test(`invalid format version ${version} is refused before database access`, async () => {
    await expect(
      new BackupRestorer().restore('no-database-user', async function* () {
        yield {
          type: 'header',
          format: 'scani-backup',
          version,
          exportedAt: '2026-11-25T00:00:00Z',
          notIncluded: [],
        };
        yield { type: 'end', records: 2, counts: {} };
      })
    ).rejects.toMatchObject({ reason: 'not-a-backup' });
  });
}

const sourceUser = '16530000-0000-4000-8000-000000000001';
const rootId = '16530000-0000-4000-8000-000000000002';
const tokenId = '16530000-0000-4000-8000-000000000003';
function portableBudget(version: number, setting: Record<string, unknown>): BackupRecord[] {
  return [
    {
      type: 'header',
      format: 'scani-backup',
      version,
      exportedAt: '2026-12-11T00:00:00Z',
      notIncluded: [],
    },
    {
      type: 'catalog',
      table: 'token_types',
      row: { id: '16530000-0000-4000-8000-000000000004', code: 'fiat', name: 'Fiat' },
    },
    {
      type: 'row',
      table: 'transaction_categories',
      row: { id: rootId, userId: sourceUser, name: 'Root', parentId: null },
    },
    {
      type: 'row',
      table: 'monthly_category_budgets',
      row: {
        id: '16530000-0000-4000-8000-000000000005',
        userId: sourceUser,
        categoryId: rootId,
        tokenId,
        requiresRoot: true,
        month: '2026-01-01',
        limit: '0',
        ...setting,
      },
    },
    {
      type: 'end',
      records: 5,
      counts: { 'catalog:token_types': 1, transaction_categories: 1, monthly_category_budgets: 1 },
    },
  ];
}
for (const [version, setting, reason] of [
  [5, {}, 'invalid-budget'],
  [5, { rolloverEnabled: 'false' }, 'invalid-budget'],
  [5, { rolloverEnabled: 0 }, 'invalid-budget'],
  [5, { rolloverEnabled: null }, 'invalid-budget'],
  [4, { rolloverEnabled: false }, 'invalid-budget'],
  [4, { rolloverEnabled: true }, 'invalid-budget'],
  [4, { rollover_enabled: false }, 'invalid-budget'],
  [4, { rollover_enabled: true }, 'invalid-budget'],
  [5, { rolloverEnabled: true, rollover_enabled: true }, 'invalid-budget'],
  [5, { rolloverEnabled: false, rollover_enabled: false }, 'invalid-budget'],
] as const)
  test(`format${version} ${JSON.stringify(setting)} refuses before catalog or target writes`, async () => {
    const db = getDb();
    let catalogReads = 0,
      targetWrites = 0;
    const select = spyOn(db, 'select').mockImplementation(() => {
      catalogReads++;
      throw new Error('catalog read tripwire');
    });
    const transaction = spyOn(db, 'transaction').mockImplementation(async () => {
      targetWrites++;
      throw new Error('target write tripwire');
    });
    try {
      await expect(
        new BackupRestorer().restore(sourceUser, async function* () {
          yield* portableBudget(version, setting);
        })
      ).rejects.toMatchObject({ reason });
      expect(catalogReads).toBe(0);
      expect(targetWrites).toBe(0);
    } finally {
      select.mockRestore();
      transaction.mockRestore();
    }
  });
for (const [version, setting] of [
  [4, {}],
  [5, { rolloverEnabled: false }],
  [5, { rolloverEnabled: true }],
] as const)
  test(`valid format${version} ${JSON.stringify(setting)} scores the catalog tripwire`, async () => {
    const db = getDb();
    let catalogReads = 0;
    const select = spyOn(db, 'select').mockImplementation(() => {
      catalogReads++;
      throw new Error('scored catalog tripwire');
    });
    try {
      await expect(
        new BackupRestorer().restore(sourceUser, async function* () {
          yield* portableBudget(version, setting);
        })
      ).rejects.toThrow('scored catalog tripwire');
      expect(catalogReads).toBe(1);
    } finally {
      select.mockRestore();
    }
  });

for (const repeatedVersion of [4, 5, 6])
  test(`a repeated format${repeatedVersion} header cannot change restore validation or reach catalog writes`, async () => {
    const rows = portableBudget(5, { rolloverEnabled: true });
    rows.splice(1, 0, {
      type: 'header',
      format: 'scani-backup',
      version: repeatedVersion,
      exportedAt: '2026-12-11T00:00:00Z',
      notIncluded: [],
    });
    const end = rows.at(-1);
    if (end?.type === 'end') end.records++;
    const db = getDb();
    let reads = 0,
      writes = 0;
    const select = spyOn(db, 'select').mockImplementation(() => {
      reads++;
      throw new Error('repeated-header catalog tripwire');
    });
    const transaction = spyOn(db, 'transaction').mockImplementation(async () => {
      writes++;
      throw new Error('repeated-header target tripwire');
    });
    try {
      await expect(
        new BackupRestorer().restore(sourceUser, async function* () {
          yield* rows;
        })
      ).rejects.toMatchObject({ reason: 'not-a-backup' });
      expect(reads).toBe(0);
      expect(writes).toBe(0);
    } finally {
      select.mockRestore();
      transaction.mockRestore();
    }
  });
