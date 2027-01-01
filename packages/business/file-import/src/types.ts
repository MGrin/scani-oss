// `ExtractedHolding` lives in `@scani/shared` so the worker's job
// returnvalue and the frontend review screen agree on the shape without
// the frontend maintaining a second copy.
export type { ExtractedHolding } from '@scani/shared';

import type { ExtractedHolding } from '@scani/shared';
import type { AmbiguousDateOrder } from './dates';
import type { SpreadsheetRefusalReason } from './spreadsheet';

/** Common transaction format normalized from any bank statement */
export interface ParsedTransaction {
  date: Date;
  description: string;
  amount: number;
  currency: string;
  /**
   * A charge the bank levied ON TOP of `amount`, as an unsigned magnitude in
   * the same currency — a Revolut ATM row is `Amount -120.00, Fee 1.50` and
   * its Balance column has moved by 121.50.
   *
   * Absent when the statement has no fee column or the cell is blank. Zero is
   * normalised away for the same reason: a `0.00` in every row of a Revolut
   * export is the column existing, not a fee being charged, and a ledger full
   * of zero-value rows is noise the user has to read past.
   */
  fee?: number;
  /** Running balance after this transaction (if available) */
  balance?: number;
  /** Original row data for debugging */
  raw?: Record<string, string>;
  /** The source's own id for the row, unique in the file and the same in a later export. */
  id?: string;
  /** What the source says the row is. Absent: money in or out, by the sign of `amount`. */
  kind?: 'deposit' | 'withdraw' | 'interest' | 'reward' | 'fee' | 'swap_in' | 'swap_out';
  income?: 'dividend';
  /** The security a dividend, or the tax on it, was paid for. */
  paidBy?: { isin: string; symbol?: string };
  /** The two sides of one currency conversion share it. */
  group?: string;
}

export type BrokerCode = 'trade-republic' | 'trading212' | 'degiro';

export interface TradeMoney {
  amount: string;
  currency: string;
}

export type TradedSecurity =
  | { type: 'isin'; isin: string; name: string; ticker?: string }
  | { type: 'crypto'; symbol: string; name: string };

/** One movement of a security, as a broker's file states it. Amounts are decimal strings. */
export interface ParsedTrade {
  id: string;
  date: Date;
  /** A transfer is shares that moved without a payment, such as a split. */
  kind: 'buy' | 'sell' | 'transfer_in' | 'transfer_out';
  security: TradedSecurity;
  /** Signed: negative when shares leave. */
  quantity: string;
  description: string;
  /** Per share, in the currency the file quotes it in. */
  price?: TradeMoney;
  /** Signed, without the fee. */
  cash?: TradeMoney;
  /** Unsigned, charged on top of `cash`. */
  fee?: TradeMoney;
  raw: Record<string, string>;
}

/** A broker's file that is not read at all, and why. */
export type BrokerRefusal = { broker: BrokerCode } & (
  | { reason: 'unknown-columns'; columns: string[] }
  | { reason: 'trades-only-file' }
);

/** Result of parsing a bank statement file */
export interface ParseResult {
  transactions: ParsedTransaction[];
  /** Direct holdings extracted from the file (final balances per currency/asset) */
  holdings: ExtractedHolding[];
  /** Detected or overridden format */
  format: StatementFormat;
  /** Bank template used (for CSV) */
  bankTemplate?: string;
  /** Currency detected from the file */
  detectedCurrency?: string;
  /**
   * A currency the file names without a Currency column — a symbol or code
   * in the amounts, the amount header, a column of one code, or a sheet's
   * preamble. Only ever preselected for the owner to confirm (SC-1735).
   */
  suggestedCurrency?: string;
  /** Errors encountered during parsing (non-fatal) */
  warnings: string[];
  /**
   * Set when nothing in the file says whether `03/04` is 3 April or 4 March.
   * `transactions` is then empty: the parse stops rather than guess, and the
   * caller asks and re-parses with a `dateOrder` (SC-1291).
   */
  ambiguousDateOrder?: AmbiguousDateOrder;
  /**
   * What the account held when the statement's period ended, for a statement
   * that says (IB, MT940, CAMT.053).
   */
  positions?: StatementPositions;
  needsColumnMapping?: { headers: string[]; rowCount: number };
  /**
   * Set when the file is one this package will not read, such as a binary
   * `.xls`. `transactions` is then empty, and the caller tells the owner why.
   */
  refusal?: SpreadsheetRefusalReason;
  /** Set when the file is a broker's own export, whose trades are then in `trades`. */
  broker?: BrokerCode;
  trades?: ParsedTrade[];
  brokerRefusal?: BrokerRefusal;
}

/**
 * An account's holdings as a statement reports them at the end of its period.
 * `asOf` is null when the statement names no period end: the figures are then
 * not dated, and nothing can be anchored on them.
 */
export interface StatementPositions {
  asOf: Date | null;
  cash: Array<{ currency: string; balance: string }>;
  securities: Array<{ symbol: string; quantity: string }>;
}

export type StatementFormat =
  | 'csv'
  | 'ofx'
  | 'mt940'
  | 'camt053'
  | 'ib-csv'
  | 'pdf'
  | 'qif'
  | 'xlsx'
  | 'xls';

/** Column mapping for CSV files — maps logical fields to column names/indices */
export interface CsvColumnMapping {
  date: string;
  description: string;
  amount: string;
  /** If the bank splits credits/debits into separate columns */
  credit?: string;
  debit?: string;
  currency?: string;
  balance?: string;
  /**
   * A separate charge column, levied on top of `amount` in the same currency.
   * Revolut, Wise and most FX-capable accounts export one; leaving it unmapped
   * dropped the charge silently and left the derived opening balance short by
   * exactly the fees (SC-136).
   */
  fee?: string;
  /** Date format string (e.g., 'dd/MM/yyyy', 'yyyy-MM-dd') */
  dateFormat?: string;
  /** Number of header rows to skip */
  skipRows?: number;
  /** CSV delimiter (default: auto-detect) */
  delimiter?: string;
}

/** Built-in bank CSV templates */
export const BANK_TEMPLATES: Record<string, CsvColumnMapping> = {
  revolut: {
    date: 'Started Date',
    description: 'Description',
    amount: 'Amount',
    currency: 'Currency',
    balance: 'Balance',
    fee: 'Fee',
    dateFormat: 'yyyy-MM-dd HH:mm:ss',
  },
  tinkoff: {
    date: 'Дата операции',
    description: 'Описание',
    amount: 'Сумма операции',
    currency: 'Валюта операции',
    balance: 'Остаток после операции',
    dateFormat: 'dd.MM.yyyy HH:mm:ss',
  },
  sberbank: {
    date: 'Дата',
    description: 'Описание операции',
    amount: 'Сумма',
    currency: 'Валюта',
    balance: 'Остаток',
    dateFormat: 'dd.MM.yyyy',
    delimiter: ';',
  },
  alfabank: {
    date: 'Дата операции',
    description: 'Назначение платежа',
    amount: 'Сумма',
    currency: 'Валюта',
    dateFormat: 'dd.MM.yyyy',
    delimiter: ';',
  },
  wise: {
    date: 'Date',
    description: 'Description',
    amount: 'Amount',
    currency: 'Currency',
    balance: 'Running Balance',
    // Wise's statement export spells it `Total fees` — its `Exchange To
    // Amount` rows carry the conversion charge there rather than in `Amount`.
    fee: 'Total fees',
    dateFormat: 'dd-MM-yyyy',
  },
  monzo: {
    date: 'Date',
    description: 'Name',
    amount: 'Amount',
    currency: 'Currency',
    dateFormat: 'dd/MM/yyyy',
  },
  generic: {
    date: 'date',
    description: 'description',
    amount: 'amount',
    currency: 'currency',
    balance: 'balance',
    fee: 'fee',
  },
};
