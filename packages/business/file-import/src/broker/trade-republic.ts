import type { Decimal } from '@scani/shared';
import type { ParsedTransaction, TradedSecurity } from '../types';
import {
  amountNotAdded,
  type BrokerRows,
  type BrokerTable,
  eachRow,
  importedAsPlainCash,
  notImported,
  plainDecimal,
  recordOf,
  sharesWithoutCost,
  TypeTally,
  uniqueIds,
} from './table';

const SIGNATURE = [
  'datetime',
  'account_type',
  'category',
  'type',
  'symbol',
  'shares',
  'amount',
  'currency',
  'transaction_id',
];

/** Every column seen in the "Transaction export"; sources in `tests/fixtures/README.md`. */
export const TRADE_REPUBLIC_COLUMNS: ReadonlySet<string> = new Set([
  ...SIGNATURE,
  'date',
  'asset_class',
  'name',
  'price',
  'fee',
  'tax',
  'original_amount',
  'original_currency',
  'fx_rate',
  'description',
  'counterparty_name',
  'counterparty_iban',
  'payment_reference',
  'mcc_code',
  'value_date',
]);

export const isTradeRepublic = (header: readonly string[]) =>
  SIGNATURE.every((column) => header.includes(column));

/**
 * The id of a row, from its cells by column name. It also names a row stored
 * before Scani read this file as a broker's, whose raw cells were kept.
 */
export const tradeRepublicId = (row: Readonly<Record<string, unknown>>) => {
  const cell = (name: string) => String(row[name] ?? '').trim();
  const own =
    cell('transaction_id') ||
    ['datetime', 'type', 'symbol', 'amount', 'shares'].map(cell).join(':');
  return `trade-republic:${own}`;
};

const DIVIDENDS = new Set(['DIVIDEND', 'DISTRIBUTION', 'DIVIDEND_EQUIVALENT_PAYMENT']);
const REWARDS = new Set([
  'ADDITIONAL_INCOME',
  'BENEFITS_SAVEBACK',
  'BONUS',
  'KINDERGELD_BONUS',
  'PEA_MARKETING',
  'REFERRAL',
  'STOCKPERK',
]);
const CHARGES = new Set(['CARD_ORDERING_FEE', 'FEE', 'TAX']);
/** German tax rows: the amount is zero and the money is in `tax`. */
const TAX_ONLY = new Set([
  'EARNINGS',
  'PRE_DETERMINED_TAX_BASE',
  'SEC_ACCOUNT',
  'TAX_OPTIMIZATION',
]);
const PLAIN_CASH = new Set([
  'CARD_TRANSACTION',
  'CARD_TRANSACTION_INTERNATIONAL',
  'CARD_TRANSACTION_REFUND',
  'CARD_TRANSACTION_REFUND_REVERSAL',
  'COMPENSATION',
  'CUSTOMER_INBOUND',
  'CUSTOMER_INPAYMENT',
  'CUSTOMER_INPAYMENT_REVERSAL',
  'CUSTOMER_OUTBOUND_REQUEST',
  'EARLY_REDEMPTION',
  'FINAL_MATURITY',
  'GENERAL_INBOUND',
  'GIFT',
  'LIQUIDATION_PROCEEDS',
  'MANUAL',
  'MANUAL_CASH_TRANSFER',
  'PAYMENT',
  'TILG',
  'TRANSFER_DIRECT_DEBIT_INBOUND',
  'TRANSFER_IN',
  'TRANSFER_INBOUND',
  'TRANSFER_INSTANT_INBOUND',
  'TRANSFER_INSTANT_OUTBOUND',
  'TRANSFER_OUT',
  'TRANSFER_OUTBOUND',
  'VIBAN_TRANSFER_INBOUND',
  'VIBAN_TRANSFER_OUTBOUND',
]);

/**
 * What a cash row is. Money out of an income type is a correction: as a `fee`
 * it takes the income back without reading as money the owner withdrew.
 */
function cashKind(type: string, out: boolean): NonNullable<ParsedTransaction['kind']> {
  if (type === 'INTEREST_PAYMENT') return out ? 'fee' : 'interest';
  if (DIVIDENDS.has(type) || REWARDS.has(type) || CHARGES.has(type)) return out ? 'fee' : 'reward';
  return out ? 'withdraw' : 'deposit';
}

function instant(cell: string | undefined): Date {
  // A time without an offset would be read in the zone of the machine.
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?(Z|[+-]\d\d:\d\d)$/.exec(cell ?? '');
  if (!match) throw new Error('datetime is not a time with an offset');
  const date = new Date(`${match[1]}${(match[2] ?? '').slice(0, 4)}${match[3]}`);
  if (Number.isNaN(date.getTime())) throw new Error('datetime is not a time');
  return date;
}

/**
 * Trade Republic's "Transaction export": one signed row per event, `fee` and
 * `tax` beside `amount` and never in it, the ISIN (or a coin's code) in `symbol`.
 */
export function parseTradeRepublic(table: BrokerTable): BrokerRows {
  const result: BrokerRows = { transactions: [], trades: [], warnings: [] };
  const plain = new TypeTally();
  const unread = new TypeTally();
  const costless = new TypeTally();
  const valued = new TypeTally();
  const ids = uniqueIds();
  const seen = new Set<string>();

  eachRow(table, result.warnings, (cells) => {
    const row = recordOf(table.header, cells);
    const category = row.category ?? '';
    const type = row.type ?? '';
    const date = instant(row.datetime);
    const amount = plainDecimal(row.amount, 'amount');
    const fee = plainDecimal(row.fee, 'fee');
    const tax = plainDecimal(row.tax, 'tax');
    const shares = plainDecimal(row.shares, 'shares');
    const currency = (row.currency ?? '').toUpperCase();
    if ([amount, fee, tax].some((money) => money && !money.isZero()) && currency === '') {
      throw new Error('the row has an amount and no currency');
    }

    // Two exports joined into one file repeat whole rows.
    const whole = JSON.stringify(cells);
    if (row.transaction_id && seen.has(whole)) return;
    seen.add(whole);
    const id = ids(tradeRepublicId(row));

    const symbol = row.symbol ?? '';
    const isin = symbol !== '' && row.asset_class !== 'CRYPTO' ? symbol : undefined;
    const cash = (
      suffix: string,
      money: Decimal,
      kind: NonNullable<ParsedTransaction['kind']>,
      more: Partial<ParsedTransaction> = {}
    ) => {
      if (money.isZero()) return;
      result.transactions.push({
        id: `${id}${suffix}`,
        date,
        description: row.description || row.name || type,
        amount: money.toNumber(),
        currency,
        kind,
        raw: row,
        ...more,
      });
    };

    if (category === 'CASH') {
      const income = DIVIDENDS.has(type) ? ({ income: 'dividend' } as const) : {};
      const paidBy = DIVIDENDS.has(type) && isin ? { paidBy: { isin } } : {};
      if (amount) {
        cash('', amount, cashKind(type, amount.isNegative()), { ...income, ...paidBy });
        const known =
          type === 'INTEREST_PAYMENT' ||
          [DIVIDENDS, REWARDS, CHARGES, TAX_ONLY, PLAIN_CASH].some((types) => types.has(type));
        if (!known && !amount.isZero()) plain.add(type);
      }
      if (fee) cash(':charge', fee, fee.isNegative() ? 'fee' : 'reward');
      if (tax) cash(':tax', tax, tax.isNegative() ? 'fee' : 'reward', { ...income, ...paidBy });
      return;
    }

    const isTrade = category === 'TRADING';
    const isMove = category === 'CORPORATE_ACTION' || category === 'DELIVERY';
    // Shares for money is a trade, whatever the broker files it under. Shares
    // and money on the same side are two facts, such as cash beside new shares.
    if ((!isTrade && !isMove) || !shares || shares.isZero() || symbol === '') {
      unread.add(`${category} ${type}`);
      return;
    }
    const arrives = shares.isPositive();
    const stated = amount !== null && !amount.isZero();
    // Money in beside delivered shares may only be what they are worth.
    const onlyValued = category === 'DELIVERY' && stated && amount.isPositive();
    const pays = stated && !onlyValued;
    const bothWays = pays && amount.isPositive() !== arrives;
    if (isTrade && pays && !bothWays) {
      unread.add(`${category} ${type}`);
      return;
    }
    const name = row.name || symbol;
    const security: TradedSecurity = isin
      ? { type: 'isin', isin, name }
      : { type: 'crypto', symbol: symbol.toUpperCase(), name };
    const price = plainDecimal(row.price, 'price');
    result.trades.push({
      id,
      date,
      kind:
        isTrade || bothWays ? (arrives ? 'buy' : 'sell') : arrives ? 'transfer_in' : 'transfer_out',
      security,
      quantity: shares.toFixed(),
      description: row.description || type,
      ...(price && currency ? { price: { amount: price.toFixed(), currency } } : {}),
      ...(bothWays ? { cash: { amount: amount.toFixed(), currency } } : {}),
      ...(bothWays && fee?.isNegative() ? { fee: { amount: fee.abs().toFixed(), currency } } : {}),
      raw: row,
    });
    if (onlyValued) valued.add(type);
    else if (!bothWays) costless.add(type);
    if (pays && !bothWays) cash(':cash', amount, amount.isNegative() ? 'fee' : 'reward');
    // Ingest writes the fee of a trade that has a payment; any other fee is a row here.
    if (fee && !(bothWays && fee.isNegative())) {
      cash(':charge', fee, fee.isNegative() ? 'fee' : 'reward');
    }
    if (tax) cash(':tax', tax, tax.isNegative() ? 'fee' : 'reward');
  });

  result.warnings.push(
    ...plain.warnings(importedAsPlainCash),
    ...unread.warnings(notImported),
    ...costless.warnings(sharesWithoutCost),
    ...valued.warnings(amountNotAdded)
  );
  return result;
}
