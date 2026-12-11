import { expect, test } from 'bun:test';
import { join } from 'node:path';
import postgres from 'postgres';
import { readMigrationFiles } from '../src/migration-files';
import { applyMigrations } from '../src/migration-runner';

test('generated rollover migration preserves populated bases and defaults every existing setting off', async () => {
  const folder = join(import.meta.dir, '../src/migrations');
  const files = readMigrationFiles(folder);
  const additions = files.filter((file) => file.tag.endsWith('_monthly_category_budget_rollover'));
  expect(additions).toHaveLength(1);
  const addition = additions[0]!;
  const url = new URL(process.env.DATABASE_URL!);
  expect(['localhost', '127.0.0.1']).toContain(url.hostname);
  const admin = postgres(url.href, { max: 1, onnotice: () => {} });
  const database = `rollover_migration_${crypto.randomUUID().replaceAll('-', '')}`;
  let client: postgres.Sql | undefined;
  try {
    await admin.unsafe(`CREATE DATABASE "${database}"`);
    url.pathname = `/${database}`;
    client = postgres(url.href, { max: 1, onnotice: () => {} });
    const prefix = join(process.env.TMPDIR ?? '/tmp', database);
    for (const file of files.filter(
      (f) => f.tag <= '20261126010000_monthly_category_budgets_compatibility'
    )) {
      await Bun.write(join(prefix, `${file.tag}.sql`), await Bun.file(file.file).text());
    }
    await applyMigrations(client, { folder: prefix });
    const owner = crypto.randomUUID(),
      category = crypto.randomUUID(),
      token = crypto.randomUUID();
    await client`insert into users(id,email,name) values(${owner},${`${owner}@test.invalid`},'Synthetic migration owner')`;
    await client`insert into transaction_categories(id,user_id,name) values(${category},${owner},'Synthetic base')`;
    const [fiat] = await client`select id from token_types where code='fiat'`;
    expect(fiat).toBeDefined();
    await client`insert into tokens(id,symbol,name,type_id) values(${token},'SYN','Synthetic migration currency',${fiat!.id})`;
    for (const [month, limit] of [
      ['2025-01-01', '0'],
      ['2025-02-01', '999999999999999.000000000000000001'],
    ]) {
      await client`insert into monthly_category_budgets(user_id,category_id,token_id,month,"limit") values(${owner},${category},${token},${month!},${limit!})`;
    }
    const before =
      await client`select id,user_id,category_id,token_id,month::text,"limit",created_at::text,updated_at::text from monthly_category_budgets order by month`;
    await Bun.write(join(prefix, `${addition.tag}.sql`), await Bun.file(addition.file).text());
    const result = await applyMigrations(client, { folder: prefix });
    expect(result.applied).toEqual([addition.tag]);
    const after =
      await client`select id,user_id,category_id,token_id,month::text,"limit",created_at::text,updated_at::text from monthly_category_budgets order by month`;
    expect([...after]).toEqual([...before]);
    const settings =
      await client`select rollover_enabled from monthly_category_budgets order by month`;
    expect([...settings]).toEqual([{ rollover_enabled: false }, { rollover_enabled: false }]);
    const [column] =
      await client`select is_nullable,column_default from information_schema.columns where table_schema='public' and table_name='monthly_category_budgets' and column_name='rollover_enabled'`;
    expect(column).toMatchObject({ is_nullable: 'NO', column_default: 'false' });
  } finally {
    await client?.end();
    await admin.end();
  }
});
