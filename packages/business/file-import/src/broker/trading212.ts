import { Decimal } from '@scani/shared';
import type { ParsedTrade, ParsedTransaction, TradeMoney } from '../types';
import {
  type BrokerRows,
  type BrokerTable,
  eachRow,
  inMajorUnit,
  notImported,
  plainDecimal,
  recordOf,
  sharesWithoutCost,
  TypeTally,
  uniqueIds,
} from './table';

const PLAIN_COLUMNS = [
  'Action',
  'Time',
  'Time (UTC)',
  'ISIN',
  'Ticker',
  'Name',
  'Notes',
  'ID',
  'No. of shares',
  'Exchange rate',
  'Merchant name',
  'Merchant category',
];
const TRADE_CHARGES = [
  'Currency conversion fee',
  'Transaction fee',
  'Finra fee',
  'Stamp duty',
  'Stamp duty reserve tax',
  'French transaction tax',
];
const MONEY_COLUMNS = new Set([
  ...TRADE_CHARGES,
  'Price / share',
  'Result',
  'Total',
  'Withholding tax',
  'Charge amount',
  'Deposit fee',
  'Currency conversion from amount',
  'Currency conversion to amount',
]);

/**
 * The file carries only the columns its rows use, and names a currency either
 * beside the amount, `Currency (Total)`, or in older files in it, `Total (EUR)`.
 */
export function isTrading212Column(column: string): boolean {
  if (PLAIN_COLUMNS.includes(column) || MONEY_COLUMNS.has(column)) return true;
  const paired = /^Currency \((.+)\)$/.exec(column);
  if (paired) return MONEY_COLUMNS.has(paired[1]!);
  const older = /^(.+) \([A-Z]{3}\)$/.exec(column);
  return older !== null && MONEY_COLUMNS.has(older[1]!);
}

export const isTrading212 = (header: readonly string[]) =>
  header.includes('Action') &&
  (header.includes('Time') || header.includes('Time (UTC)')) &&
  header.some((column) => /^Total( \([A-Z]{3}\))?$/.test(column));

const SHARES_IN = new Set([
  'Custom stock distribution',
  'Scrip stock dividends',
  'Spin off',
  'Stock distribution',
  'Stock dividends',
  'Stock split open',
  'Transfer in',
]);
const SHARES_OUT = new Set(['Stock split close', 'Transfer out']);

/** `as-signed` is an adjustment, whose sign the file gives. */
const CASH_ACTIONS: Record<
  string,
  { kind: NonNullable<ParsedTransaction['kind']>; sign: 'in' | 'out' | 'as-signed' }
> = {
  Deposit: { kind: 'deposit', sign: 'in' },
  Withdrawal: { kind: 'withdraw', sign: 'out' },
  'Card credit': { kind: 'deposit', sign: 'in' },
  'Card refund': { kind: 'deposit', sign: 'in' },
  'Card debit': { kind: 'withdraw', sign: 'out' },
  'New card cost': { kind: 'fee', sign: 'out' },
  'ADR Fee': { kind: 'fee', sign: 'out' },
  'Spending cashback': { kind: 'reward', sign: 'in' },
  'Interest on cash': { kind: 'interest', sign: 'as-signed' },
  'Lending interest': { kind: 'interest', sign: 'as-signed' },
  'Result adjustment': { kind: 'reward', sign: 'as-signed' },
};

function instant(cell: string | undefined): Date {
  const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(\.\d+)?(Z|\+00:00)?$/.exec(cell ?? '');
  const date = match
    ? new Date(`${match[1]}T${match[2]}${(match[3] ?? '.').padEnd(4, '0').slice(0, 4)}Z`)
    : null;
  if (!date || Number.isNaN(date.getTime())) throw new Error('Time is not a time');
  return date;
}

function moneyIn(row: Record<string, string>, column: string) {
  const older = Object.keys(row).find(
    (name) => name.startsWith(`${column} (`) && /^[A-Z]{3}\)$/.test(name.slice(column.length + 2))
  );
  const amount = plainDecimal(row[column] ?? (older ? row[older] : ''), column);
  const currency = older ? older.slice(-4, -1) : (row[`Currency (${column})`] ?? '');
  if (amount === null) return null;
  if (currency === '') {
    if (amount.isZero()) return null;
    throw new Error(`${column} has no currency`);
  }
  return inMajorUnit(amount, currency);
}

const stated = (money: { amount: Decimal; currency: string }): TradeMoney => ({
  amount: money.amount.toFixed(),
  currency: money.currency,
});

/**
 * The id of a row, from its cells by column name. It also names a row stored
 * when the file was read as plain money by columns a person chose. A row
 * without an ID, as a dividend is, is named by its content, and one whose
 * content cannot be read throws.
 */
export function trading212Id(raw: Readonly<Record<string, unknown>>): string {
  const row = Object.fromEntries(
    Object.entries(raw).map(([name, cell]) => [name, String(cell ?? '').trim()])
  );
  if (row.ID) return `trading212:${row.ID}`;
  const total = moneyIn(row, 'Total');
  return `trading212:${[
    instant(row['Time (UTC)'] ?? row.Time).toISOString(),
    row.Action,
    row.ISIN,
    total?.amount.toFixed(),
    total?.currency,
  ].join(':')}`;
}

/**
 * Trading 212's history export. `Total` is what the cash moved by, in the
 * account's currency: after the charges on a trade, after foreign tax on a
 * dividend. It has no sign on a trade, so the action gives it.
 */
export function parseTrading212(table: BrokerTable): BrokerRows {
  const result: BrokerRows = { transactions: [], trades: [], warnings: [] };
  const unread = new TypeTally();
  const costless = new TypeTally();
  const ids = uniqueIds();
  const seen = new Set<string>();

  eachRow(table, result.warnings, (cells) => {
    const row = recordOf(table.header, cells);
    const action = row.Action ?? '';
    const date = instant(row['Time (UTC)'] ?? row.Time);
    const whole = JSON.stringify(cells);
    if (row.ID && seen.has(whole)) return;
    seen.add(whole);
    const total = moneyIn(row, 'Total');
    const id = ids(trading212Id(row));
    const isin = row.ISIN || undefined;
    const description = [action, row['Merchant name'] || row.Name || row.Notes]
      .filter(Boolean)
      .join(' — ');
    const cash = (
      money: { amount: Decimal; currency: string },
      kind: NonNullable<ParsedTransaction['kind']>,
      more: Partial<ParsedTransaction> = {}
    ) => {
      if (money.amount.isZero()) return;
      result.transactions.push({
        id,
        date,
        description,
        amount: money.amount.toNumber(),
        currency: money.currency,
        kind,
        raw: row,
        ...more,
      });
    };

    const order = /^(?:Market|Limit|Stop|Stop limit) (buy|sell)$/.exec(action)?.[1];
    const moves = SHARES_IN.has(action) ? 1 : SHARES_OUT.has(action) ? -1 : 0;
    if (order || moves !== 0) {
      const shares = plainDecimal(row['No. of shares'], 'No. of shares');
      if (!isin || !shares || shares.isZero()) throw new Error(`${action} names no shares`);
      if (order && !total) throw new Error(`${action} has no Total`);
      const price = moneyIn(row, 'Price / share');
      const arrives = order ? order === 'buy' : moves > 0;
      const trade: ParsedTrade = {
        id,
        date,
        kind:
          order === 'buy' || order === 'sell' ? order : arrives ? 'transfer_in' : 'transfer_out',
        security: {
          type: 'isin',
          isin,
          name: row.Name || row.Ticker || isin,
          ...(row.Ticker ? { ticker: row.Ticker } : {}),
        },
        quantity: (arrives ? shares.abs() : shares.abs().neg()).toFixed(),
        description,
        ...(price && !price.amount.isZero() ? { price: stated(price) } : {}),
        raw: row,
      };
      if (order && total) {
        // `Total` holds every charge. One in its currency is told apart; one in
        // another stays inside, since nothing says at which rate it was taken.
        const charges = TRADE_CHARGES.flatMap((column) => moneyIn(row, column) ?? [])
          .filter((charge) => charge.currency === total.currency)
          .reduce((sum, charge) => sum.plus(charge.amount.abs()), new Decimal(0));
        const paid = total.amount.abs();
        trade.cash = stated({
          amount: arrives ? paid.minus(charges).neg() : paid.plus(charges),
          currency: total.currency,
        });
        if (!charges.isZero()) trade.fee = stated({ amount: charges, currency: total.currency });
      } else {
        costless.add(action);
      }
      result.trades.push(trade);
      return;
    }

    if (action === 'Currency conversion') {
      const from = moneyIn(row, 'Currency conversion from amount');
      const to = moneyIn(row, 'Currency conversion to amount');
      if (!from || !to) throw new Error('Currency conversion names no amounts');
      cash({ ...from, amount: from.amount.abs().neg() }, 'swap_out', { group: id });
      cash({ ...to, amount: to.amount.abs() }, 'swap_in', { group: id, id: `${id}:to` });
      return;
    }

    if (action.startsWith('Dividend')) {
      if (!total) throw new Error(`${action} has no Total`);
      cash(total, total.amount.isNegative() ? 'fee' : 'reward', {
        income: 'dividend',
        ...(isin ? { paidBy: { isin, ...(row.Ticker ? { symbol: row.Ticker } : {}) } } : {}),
      });
      return;
    }

    const rule = Object.hasOwn(CASH_ACTIONS, action) ? CASH_ACTIONS[action] : undefined;
    if (!rule) {
      unread.add(action);
      return;
    }
    if (!total) throw new Error(`${action} has no Total`);
    const size = total.amount.abs();
    const amount =
      rule.sign === 'as-signed' ? total.amount : rule.sign === 'in' ? size : size.neg();
    cash(
      { ...total, amount },
      rule.sign === 'as-signed' && amount.isNegative() ? 'fee' : rule.kind
    );
  });

  result.warnings.push(...unread.warnings(notImported), ...costless.warnings(sharesWithoutCost));
  return result;
}
