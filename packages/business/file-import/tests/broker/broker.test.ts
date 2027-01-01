import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { Decimal } from '@scani/shared';
import { brokerRowIds, type ParseResult, parseStatement } from '../../src/index';
import type { BrokerCode } from '../../src/types';

const fixture = (name: string) =>
  Bun.file(join(import.meta.dir, '../fixtures/broker', name)).text();
const parse = (csv: string) => parseStatement(csv, 'export.csv');

/** Shares per security, and money per currency from every row, trade and fee. */
function totals(result: ParseResult) {
  const sums = new Map<string, Decimal>();
  const add = (key: string, amount: string | number) =>
    sums.set(key, (sums.get(key) ?? new Decimal(0)).plus(amount));
  for (const tx of result.transactions) add(tx.currency ?? '', tx.amount);
  for (const { security, quantity, cash, fee } of result.trades ?? []) {
    add(security.type === 'isin' ? security.isin : security.symbol, quantity);
    if (cash) add(cash.currency, cash.amount);
    if (fee) add(fee.currency, new Decimal(fee.amount).neg().toFixed());
  }
  return Object.fromEntries([...sums].map(([key, sum]) => [key, sum.toFixed()]));
}

const ids = (result: ParseResult) => [
  ...result.transactions.map((tx) => tx.id),
  ...(result.trades ?? []).map((trade) => trade.id),
];

const FILES: Array<{ file: string; broker: BrokerCode; cash: Record<string, string> }> = [
  { file: 'trade-republic.csv', broker: 'trade-republic', cash: { EUR: '900' } },
  { file: 'trading212.csv', broker: 'trading212', cash: { GBP: '903' } },
  { file: 'degiro-account.csv', broker: 'degiro', cash: { EUR: '902' } },
];

describe.each(FILES)('$file', ({ file, broker, cash }) => {
  test('a deposit, a buy, a sell and a dividend give the shares and the cash', async () => {
    const result = await parse(await fixture(file));
    expect(result.broker).toBe(broker);
    expect(result.warnings).toEqual([]);
    expect(totals(result)).toEqual({ ...cash, XX0000000019: '6' });
    expect(result.trades?.map((t) => [t.kind, t.quantity, t.fee?.amount])).toEqual(
      expect.arrayContaining([
        ['buy', '10', '1'],
        ['sell', '-4', '1'],
      ])
    );
    expect(
      result.transactions.find((tx) => tx.income === 'dividend' && tx.amount > 0)
    ).toMatchObject({ kind: 'reward', amount: 5, paidBy: { isin: 'XX0000000019' } });
  });

  test('every row has an id of its own, the same on a second read', async () => {
    const csv = await fixture(file);
    const first = ids(await parse(csv));
    expect(new Set(first).size).toBe(first.length);
    expect(ids(await parse(csv))).toEqual(first);
  });

  test('an unknown column refuses the file and is named', async () => {
    const [header, ...rows] = (await fixture(file)).trimEnd().split('\n');
    const csv = [`${header},Mystery`, ...rows.map((row) => `${row},1`)].join('\n');
    const result = await parse(csv);
    expect(result.brokerRefusal).toEqual({
      broker,
      reason: 'unknown-columns',
      columns: ['Mystery'],
    });
    expect([result.transactions, result.trades ?? []]).toEqual([[], []]);
  });
});

test.each(['trade-republic.csv', 'trading212.csv'])(
  'the cells a plain reading of %s kept name each row as the broker reading does',
  async (file) => {
    const csv = await fixture(file);
    const broker = await parse(csv);
    const rows = [...broker.transactions, ...(broker.trades ?? [])];
    const idOf = brokerRowIds(broker.broker ?? null);
    for (const { id, raw } of rows) {
      expect(idOf?.(raw as Record<string, unknown>)).toBe((id ?? '').replace(/:(charge|tax)$/, ''));
    }
    expect(idOf?.({ Date: '2026-03-01', Amount: '5.00' })).toBeNull();
    expect(brokerRowIds('degiro')).toBeNull();
  }
);

test('a bank statement is not taken for a broker file', async () => {
  const result = await parse('Date,Description,Amount,Currency\n2026-03-01,Coffee,-3.50,EUR');
  expect(result.broker).toBeUndefined();
  expect(result.transactions).toHaveLength(1);
});

describe('Trade Republic', () => {
  test('a split moves shares and no money, and says the cost is missing', async () => {
    const [header] = (await fixture('trade-republic.csv')).split('\n');
    const result = await parse(
      `${header}\n"2026-06-01T00:00:00Z","2026-06-01","DEFAULT","CORPORATE_ACTION","SPLIT","STOCK","Example Corp","XX0000000019","54","","","","","EUR","","","","Split","s-1","","","",""`
    );
    expect(result.trades).toMatchObject([{ kind: 'transfer_in', quantity: '54' }]);
    expect(result.trades?.[0]?.cash).toBeUndefined();
    expect(result.warnings).toEqual([expect.stringContaining("'SPLIT' moved shares")]);
  });

  const move = async (
    type: string,
    shares: string,
    amount: string,
    fee = '',
    category = 'CORPORATE_ACTION'
  ) => {
    const [header] = (await fixture('trade-republic.csv')).split('\n');
    return parse(
      `${header}\n"2026-06-01T00:00:00Z","2026-06-01","DEFAULT","${category}","${type}","STOCK","Example Corp","XX0000000019","${shares}","","${amount}","${fee}","","EUR","","","","${type}","m-1","","","",""`
    );
  };

  test('shares a corporate action takes for money are sold for that money', async () => {
    const result = await move('REDEMPTION', '-10.00', '300.00', '-1.00');
    expect(result.trades).toMatchObject([
      { kind: 'sell', quantity: '-10', cash: { amount: '300', currency: 'EUR' } },
    ]);
    expect(totals(result)).toEqual({ EUR: '299', XX0000000019: '-10' });
    expect(result.warnings).toEqual([]);
  });

  test('money that arrives beside new shares is kept, and so is a fee', async () => {
    const result = await move('SPINOFF', '2.00', '5.00', '-1.00');
    expect(result.trades).toMatchObject([{ kind: 'transfer_in', quantity: '2' }]);
    expect(result.transactions.map((tx) => [tx.id, tx.kind, tx.amount])).toEqual([
      ['trade-republic:m-1:cash', 'reward', 5],
      ['trade-republic:m-1:charge', 'fee', -1],
    ]);
    expect(result.warnings).toEqual([expect.stringContaining("'SPINOFF' moved shares")]);
  });

  test.each([
    { type: 'TRANSFER_IN', shares: '10.00', kind: 'transfer_in' },
    { type: 'TRANSFER_OUT', shares: '-10.00', kind: 'transfer_out' },
  ])('an amount beside delivered shares is not taken for money: $type', async (row) => {
    const result = await move(row.type, row.shares, '200.00', '-1.00', 'DELIVERY');
    expect(result.trades).toMatchObject([{ kind: row.kind, quantity: String(Number(row.shares)) }]);
    expect(result.trades?.[0]?.cash).toBeUndefined();
    expect(totals(result)).toEqual({ EUR: '-1', XX0000000019: String(Number(row.shares)) });
    expect(result.warnings).toEqual([
      expect.stringMatching(
        new RegExp(`'${row.type}' .* not added to your cash.* Check your cash against the broker`)
      ),
    ]);
  });

  test('shares delivered against a payment are still bought for it', async () => {
    const result = await move('TRANSFER_IN', '10.00', '-200.00', '', 'DELIVERY');
    expect(result.trades).toMatchObject([
      { kind: 'buy', quantity: '10', cash: { amount: '-200', currency: 'EUR' } },
    ]);
    expect(result.warnings).toEqual([]);
  });
});

describe('Trading 212', () => {
  test('pence are pounds, and the older header with the currency in it is read', async () => {
    const result = await parse(
      [
        'Action,Time,ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Total (EUR),ID',
        'Market buy,2026-03-03 08:30:11,XX0000000019,EXMP,Example Corp,10,250,GBX,0.85,29.41,A-1',
      ].join('\n')
    );
    expect(result.trades).toMatchObject([
      { price: { amount: '2.5', currency: 'GBP' }, cash: { amount: '-29.41', currency: 'EUR' } },
    ]);
  });

  test('an action nobody described is left out and named', async () => {
    const [header] = (await fixture('trading212.csv')).split('\n');
    const result = await parse(
      `${header}\nMoon landing,2026-03-02 09:00:00+00:00,,,,,M-1,,,,,,,5.00,GBP,,,,,,`
    );
    expect(result.transactions).toEqual([]);
    expect(result.warnings).toEqual([expect.stringContaining("'Moon landing' not imported")]);
  });
});

describe('DEGIRO', () => {
  const account = (...rows: string[]) =>
    parse(
      [
        'Datum,Tijd,Valutadatum,Product,ISIN,Omschrijving,FX,Mutatie,,Saldo,,Order Id',
        ...rows,
      ].join('\n')
    );
  const HEAD = '03-03-2026,10:20,03-03-2026,EXAMPLE CORP,XX0000000019';

  test('the closing balance is the newest row, wherever the file starts', async () => {
    const result = await parse(await fixture('degiro-account.csv'));
    expect(result.positions?.cash).toEqual([{ currency: 'EUR', balance: '902' }]);
  });

  test('an older line without the ISIN in its text takes it from the column', async () => {
    const { trades } = await account(
      `${HEAD},"Koop 3 @ 33,9 USD",,USD,"-101,70",USD,"-101,70",o-1`
    );
    expect(trades).toMatchObject([
      { kind: 'buy', quantity: '3', security: { isin: 'XX0000000019' } },
    ]);
  });

  test('1,000 is a thousand when the money says so, and one when it does not', async () => {
    const { trades } = await account(
      `${HEAD},"Koop 1,000 Example@2 EUR (XX0000000019)",,EUR,"-2000,00",EUR,"0,00",o-2`,
      `${HEAD},"Koop 1,000 Example@2 EUR (XX0000000019)",,EUR,"-2,00",EUR,"0,00",o-3`
    );
    expect(trades?.map((t) => t.quantity)).toEqual(['1000', '1']);
  });

  test('an order whose shares cannot be read keeps its money and says so', async () => {
    const result = await account(`${HEAD},Mystery order,,EUR,"-10,00",EUR,"0,00",o-4`);
    expect(result.transactions).toMatchObject([{ amount: -10 }]);
    expect(result.warnings).toEqual([expect.stringContaining('could not read how many shares')]);
  });

  test('Transactions.csv is refused, because it has no cash and no dividends', async () => {
    const result = await parse(
      'Date,Time,Product,ISIN,Reference exchange,Venue,Quantity,Price,,Local value,,Value,,Exchange rate,Transaction and/or third,,Total,,Order ID\n'
    );
    expect(result.brokerRefusal).toEqual({ broker: 'degiro', reason: 'trades-only-file' });
  });
});
