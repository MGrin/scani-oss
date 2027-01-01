import { Decimal } from '@scani/shared';
import Papa from 'papaparse';
import type { ParsedTrade, ParsedTransaction, StatementPositions } from '../types';

/** A broker file as it is: cells by position, because DEGIRO leaves two headers blank. */
export interface BrokerTable {
  header: string[];
  rows: string[][];
}

export interface BrokerRows {
  transactions: ParsedTransaction[];
  trades: ParsedTrade[];
  warnings: string[];
  positions?: StatementPositions;
}

export function readHeader(content: string): string[] {
  const first = Papa.parse<string[]>(content.replace(/^\uFEFF/, ''), {
    preview: 1,
    skipEmptyLines: 'greedy',
  });
  return (first.data[0] ?? []).map((cell) => cell.trim());
}

export function readTable(content: string): BrokerTable {
  const parsed = Papa.parse<string[]>(content.replace(/^\uFEFF/, ''), {
    skipEmptyLines: 'greedy',
  });
  const [header = [], ...rows] = parsed.data.map((row) => row.map((cell) => cell.trim()));
  return { header, rows };
}

export function recordOf(header: readonly string[], row: readonly string[]) {
  return Object.fromEntries(
    header.flatMap((name, i) => (name === '' ? [] : [[name, row[i] ?? '']]))
  ) as Record<string, string>;
}

/** A number written with a decimal point and no grouping, or null for an empty cell. */
export function plainDecimal(cell: string | undefined, column: string): Decimal | null {
  const text = (cell ?? '').trim();
  if (text === '') return null;
  if (!/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(text)) throw new Error(`${column} is not a number`);
  return new Decimal(text);
}

/** London quotes shares in pence, and no account holds pence. */
export function inMajorUnit(amount: Decimal, currency: string) {
  return currency === 'GBX' || currency === 'GBp'
    ? { amount: amount.div(100), currency: 'GBP' }
    : { amount, currency: currency.toUpperCase() };
}

/**
 * Makes each key unique in the file by its order among equals. Rows with one
 * key are alike, and a later export keeps their order, so the id is stable.
 */
export function uniqueIds(): (key: string) => string {
  const seen = new Map<string, number>();
  return (key) => {
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    return count === 1 ? key : `${key}#${count}`;
  };
}

/** Counts rows by type, for one warning per type rather than one per row. */
export class TypeTally {
  private readonly counts = new Map<string, number>();

  add(type: string): void {
    this.counts.set(type, (this.counts.get(type) ?? 0) + 1);
  }

  warnings(say: (type: string, rows: string) => string): string[] {
    return [...this.counts].map(([type, n]) => say(type, n === 1 ? '1 row' : `${n} rows`));
  }
}

export const importedAsPlainCash = (type: string, rows: string) =>
  `${rows} of type '${type}' imported as plain money in or out, because Scani does not know this type`;

export const notImported = (type: string, rows: string) =>
  `${rows} of type '${type}' not imported, because Scani does not know this type. Check your holdings against the broker`;

export const sharesWithoutCost = (type: string, rows: string) =>
  `${rows} of type '${type}' moved shares without a payment. The share count is imported, but the file does not say what those shares cost`;

export const amountNotAdded = (type: string, rows: string) =>
  `${rows} of type '${type}' moved shares and came with an amount. The file does not say whether that money was paid, so the shares are imported as moved, not as bought or sold, and the amount was not added to your cash. Check your cash against the broker`;

export const cashWithoutShares = (type: string, rows: string) =>
  `${rows} of type '${type}' belong to an order, and Scani could not read how many shares moved. Only the money is imported. Check your holdings against the broker`;

/** Runs `read` on each row; a row it cannot read becomes a warning with its line number. */
export function eachRow(
  table: BrokerTable,
  warnings: string[],
  read: (row: string[], index: number) => void
): void {
  table.rows.forEach((row, index) => {
    try {
      read(row, index);
    } catch (error) {
      warnings.push(`Row ${index + 2}: ${error instanceof Error ? error.message : 'parse error'}`);
    }
  });
}
