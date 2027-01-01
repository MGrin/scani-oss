import { Decimal } from '@scani/shared';
import { parseStatementDate } from '../dates';
import type { ParsedTrade, ParsedTransaction } from '../types';
import {
  type BrokerRows,
  type BrokerTable,
  cashWithoutShares,
  eachRow,
  importedAsPlainCash,
  inMajorUnit,
  notImported,
  TypeTally,
  uniqueIds,
} from './table';

/** `Account.csv` in each language with a described header. The amounts have no header of their own. */
const ACCOUNT_HEADERS = [
  'Date,Time,Value date,Product,ISIN,Description,FX,Change,,Balance,,Order Id',
  'Datum,Tijd,Valutadatum,Product,ISIN,Omschrijving,FX,Mutatie,,Saldo,,Order Id',
  'Date,Heure,Date de,Produit,Code ISIN,Description,FX,Mouvements,,Solde,,ID Ordre',
  'Datum,Uhrzeit,Wertstellungsdatum,Produkt,ISIN,Beschreibung,FX,Änderung,,Saldo,,Auftrag ID',
  'Fecha,Hora,Fecha valor,Producto,ISIN,Descripción,Tipo,Variación,,Saldo,,ID Orden',
].map((header) => header.split(','));

const COLUMNS = {
  date: 0,
  time: 1,
  valueDate: 2,
  product: 3,
  isin: 4,
  description: 5,
  fx: 6,
  changeCurrency: 7,
  change: 8,
  balanceCurrency: 9,
  balance: 10,
  orderId: 11,
} as const;

export const isDegiroAccount = (header: readonly string[]) =>
  header.length >= 12 && /ISIN/.test(header[4] ?? '') && header[8] === '' && header[10] === '';

/** `Transactions.csv`: its ISIN is one column earlier, and it has no dividends and no cash. */
export const isDegiroTransactions = (header: readonly string[]) =>
  header.length >= 16 && /ISIN/.test(header[3] ?? '') && header[8] === '' && header[10] === '';

/** The columns are read by position, so each name must be the one known for its place. */
export function unknownDegiroColumns(header: readonly string[]): string[] {
  return header.filter(
    (name, i) => name !== '' && !ACCOUNT_HEADERS.some((known) => known[i] === name)
  );
}

const SWEEP = /^(?:degiro|flatex) cash sweep transfer/i;
const RESERVATION = /^reservation\b/i;
const DIVIDEND_TAX =
  /^(?:imp[oô]ts? sur (?:le )?dividende|dividend tax|withholding tax|dividendbelasting|dividendensteuer|retenci[óo]n del dividendo)/i;
const DIVIDEND = /^(?:dividend[eo]?\b|fondsaussch[üu]ttung)/i;
const INTEREST = /interest income|^(?:flatex interest|interest|rente|zinsen|interés)(?![\p{L}])/iu;
const CHARGE =
  /^(?:frais degiro de courtage|degiro transaction|degiro transactiekosten|(?:degiro )?transaktionsgeb[üu]hr|costes de transacci[óo]n|frais de connexion aux places|(?:de)?giro exchange connect(?:ion|ivity) fee|degiro aansluitingskosten|einrichtung von handelsmodalit[äa]ten|spanish transaction tax)/i;
const ORDER_CHARGE =
  /^(?:frais degiro de courtage|degiro transaction|degiro transactiekosten|(?:degiro )?transaktionsgeb[üu]hr|costes de transacci[óo]n)/i;
const MONEY_IN_OR_OUT =
  /^(?:versement de fonds|retrait de fonds|d[ée]p[ôo]t flatex|(?:processed )?(?:flatex |ideal |sofort )?(?:deposit|withdrawal|storting|terugstorting|einzahlung|auszahlung)|ingreso(?! cambio)|reservation)(?![\p{L}])/iu;
const CONVERSION =
  /^(?:(?:op[ée]ration de change|currency exchange|fx)[\s(-]*(?:cr[ée]dit|d[ée]bit)|valuta (?:creditering|debitering)|w[äa]hrungswechsel|(?:ingreso|retirada) cambio de divisa)/i;
const CURRENCY_PAIR_TRADE = /\b[A-Z]{3}\/[A-Z]{3}\s*@/;
/**
 * `Buy 5 NAME@180,25 USD (ISIN)`, in German `Kauf 5 NAME zu je 180,25 USD (ISIN)`,
 * and in older files `Koop 5 @ 180,25 USD`, with the ISIN in its column only.
 */
const TRADE =
  /^\D*?(\d[\d.,\s\u00a0\u202f]*)\s(.*)(?:@| zu je )\s*([\d.,\s\u00a0\u202f]+)\s([A-Za-z]{3})(?:\s*\(([A-Z]{2}[A-Z0-9]{9}\d)\))?$/;

/**
 * What a localised number can mean. Only one mark with three digits after it
 * is open: `1,000` is a thousand or one. The likelier reading comes first.
 */
function readings(text: string): Decimal[] {
  const bare = text.replace(/[\s\u00a0\u202f]/g, '');
  if (!/^-?\d[\d.,]*$/.test(bare)) return [];
  const marks = bare.match(/[.,]/g) ?? [];
  const last = marks.at(-1);
  if (last === undefined) return [new Decimal(bare)];
  const grouped = new Decimal(bare.replace(/[.,]/g, ''));
  if (marks.length > 1 && new Set(marks).size === 1) return [grouped];
  const at = bare.lastIndexOf(last);
  const fraction = bare.slice(at + 1);
  if (fraction === '') return [];
  const pointed = new Decimal(`${bare.slice(0, at).replace(/[.,]/g, '')}.${fraction}`);
  return marks.length === 1 && fraction.length === 3 ? [pointed, grouped] : [pointed];
}

/** An amount of money, which DEGIRO writes with two decimals. */
function money(amountCell: string | undefined, currencyCell: string | undefined) {
  if (!amountCell) return null;
  const amount = readings(amountCell)[0];
  if (!amount) throw new Error('the amount is not a number');
  if (!currencyCell) throw new Error('the amount has no currency');
  return inMajorUnit(amount, currencyCell);
}

/** The reading of quantity and price whose product is the money that moved. */
function quantityAndPrice(quantity: string, price: string, moved: Decimal | null) {
  const pairs = readings(quantity).flatMap((q) => readings(price).map((p) => ({ q, p })));
  if (pairs.length === 0) throw new Error('the quantity or the price is not a number');
  if (moved === null || moved.isZero()) return pairs[0]!;
  const miss = ({ q, p }: { q: Decimal; p: Decimal }) => q.mul(p).minus(moved.abs()).abs();
  return pairs.reduce((best, pair) => (miss(pair).lt(miss(best)) ? pair : best));
}

/** DEGIRO wraps a long cell onto a next row that has no date. */
function unwrap(table: BrokerTable): BrokerTable {
  const rows: string[][] = [];
  for (const cells of table.rows) {
    const above = rows.at(-1);
    if (cells[COLUMNS.date] || !above) {
      rows.push([...cells]);
      continue;
    }
    cells.forEach((cell, i) => {
      if (cell === '') return;
      const gap = i === COLUMNS.orderId || !above[i] ? '' : ' ';
      above[i] = `${above[i] ?? ''}${gap}${cell}`;
    });
  }
  return { header: table.header, rows };
}

/**
 * DEGIRO's account statement: every change of cash, newest first. A trade is a
 * line of text in the language of the customer, so its side is read from the
 * sign of the money and not from the word.
 */
export function parseDegiroAccount(wrapped: BrokerTable): BrokerRows {
  const table = unwrap(wrapped);
  const result: BrokerRows = { transactions: [], trades: [], warnings: [] };
  const plain = new TypeTally();
  const unread = new TypeTally();
  const shareless = new TypeTally();
  const ids = uniqueIds();
  const names = table.header.map((name, i) =>
    i === COLUMNS.change ? 'Change amount' : i === COLUMNS.balance ? 'Balance amount' : name
  );
  const tradeOfOrder = new Map<string, ParsedTrade>();
  const orderCharges: Array<{ orderId: string; row: ParsedTransaction }> = [];
  const conversions = new Map<string, ParsedTransaction[]>();
  const reserved = new Map<string, { sum: Decimal; rows: ParsedTransaction[] }>();
  const closing = new Map<string, Decimal>();
  let first: Date | null = null;
  let last: Date | null = null;
  const balances: Array<{ currency: string; amount: Decimal }> = [];

  eachRow(table, result.warnings, (cells) => {
    const at = (column: keyof typeof COLUMNS) => cells[COLUMNS[column]] ?? '';
    const date = parseStatementDate(`${at('date')} ${at('time')}`, 'day-first');
    first ??= date;
    last = date;
    const change = money(at('change'), at('changeCurrency'));
    const balance = money(at('balance'), at('balanceCurrency'));
    if (balance) balances.push(balance);

    const description = at('description');
    const orderId = at('orderId');
    // Without the description, which follows the language of the customer.
    const id = ids(
      `degiro:${[at('date'), at('time'), at('valueDate'), at('isin'), change?.currency, change?.amount.toFixed(), orderId].join(':')}`
    );
    const raw = Object.fromEntries(
      names.map((name, i) => [name || `Column ${i + 1}`, cells[i] ?? ''])
    );

    const trade = TRADE.exec(description);
    const isin = trade?.[5] ?? at('isin');
    if (trade && isin) {
      const [, quantityText, product, priceText, priceCurrency] = trade as unknown as string[];
      // Pence on the price line can settle in pounds, so compare in one unit.
      const unit = inMajorUnit(new Decimal(1), priceCurrency!);
      const comparable = change && change.currency === unit.currency;
      const { q, p } = quantityAndPrice(
        quantityText!,
        priceText!,
        comparable ? change.amount.div(unit.amount) : null
      );
      if (!change || change.amount.isZero()) {
        unread.add(description.replace(/\d.*$/, '').trim());
        return;
      }
      const buys = change.amount.isNegative();
      const parsed: ParsedTrade = {
        id,
        date,
        kind: buys ? 'buy' : 'sell',
        security: { type: 'isin', isin, name: at('product') || product!.trim() },
        quantity: (buys ? q : q.neg()).toFixed(),
        description,
        price: { amount: p.mul(unit.amount).toFixed(), currency: unit.currency },
        cash: { amount: change.amount.toFixed(), currency: change.currency },
        raw,
      };
      result.trades.push(parsed);
      if (orderId && !tradeOfOrder.has(orderId)) tradeOfOrder.set(orderId, parsed);
      return;
    }

    // The sweep to the cash account and its mirror, which states no change,
    // move money between two pockets of one balance.
    if (!change || change.amount.isZero() || SWEEP.test(description)) return;

    const out = change.amount.isNegative();
    const row: ParsedTransaction = {
      id,
      date,
      description: at('product') ? `${description} — ${at('product')}` : description,
      amount: change.amount.toNumber(),
      currency: change.currency,
      kind: out ? 'withdraw' : 'deposit',
      raw,
    };
    const paidBy = at('isin') ? { paidBy: { isin: at('isin') } } : {};

    if (CONVERSION.test(description) || CURRENCY_PAIR_TRADE.test(description)) {
      const key = [at('date'), at('time'), orderId, at('isin')].join(':');
      conversions.set(key, [...(conversions.get(key) ?? []), row]);
      row.kind = out ? 'swap_out' : 'swap_in';
    } else if (DIVIDEND_TAX.test(description) || DIVIDEND.test(description)) {
      // Money out of a dividend is its correction; as a fee it takes income back.
      Object.assign(row, { kind: out ? 'fee' : 'reward', income: 'dividend', ...paidBy });
    } else if (INTEREST.test(description)) {
      row.kind = out ? 'fee' : 'interest';
    } else if (CHARGE.test(description)) {
      row.kind = out ? 'fee' : 'reward';
      if (out && orderId && ORDER_CHARGE.test(description)) {
        orderCharges.push({ orderId, row });
        return;
      }
    } else if (RESERVATION.test(description)) {
      const seen = reserved.get(change.currency) ?? { sum: new Decimal(0), rows: [] };
      reserved.set(change.currency, {
        sum: seen.sum.plus(change.amount),
        rows: [...seen.rows, row],
      });
      return;
    } else if (!MONEY_IN_OR_OUT.test(description)) {
      const type = description.replace(/[\d:].*$/, '').trim();
      (orderId && at('isin') ? shareless : plain).add(type);
    }
    result.transactions.push(row);
  });

  for (const { orderId, row } of orderCharges) {
    const trade = tradeOfOrder.get(orderId);
    if (trade && !trade.fee) {
      trade.fee = { amount: new Decimal(row.amount).abs().toFixed(), currency: row.currency };
    } else {
      result.transactions.push(row);
    }
  }

  // A reservation is taken back when the deposit itself is booked.
  for (const { sum, rows } of reserved.values()) {
    if (!sum.isZero()) result.transactions.push(...rows);
  }

  for (const legs of conversions.values()) {
    const open: ParsedTransaction[] = [];
    for (const leg of legs) {
      const other = open.findIndex((o) => o.kind !== leg.kind && o.currency !== leg.currency);
      if (other === -1) {
        leg.group = leg.id;
        open.push(leg);
      } else {
        leg.group = open[other]!.id;
        open.splice(other, 1);
      }
    }
  }

  // Newest first, unless the dates run the other way.
  const oldestFirst = first !== null && last !== null && (first as Date) < (last as Date);
  for (const { currency, amount } of oldestFirst ? [...balances].reverse() : balances) {
    if (!closing.has(currency)) closing.set(currency, amount);
  }
  if (closing.size > 0) {
    result.positions = {
      asOf: oldestFirst ? last : first,
      cash: [...closing].map(([currency, amount]) => ({ currency, balance: amount.toFixed() })),
      securities: [],
    };
  }

  result.warnings.push(
    ...plain.warnings(importedAsPlainCash),
    ...unread.warnings(notImported),
    ...shareless.warnings(cashWithoutShares)
  );
  return result;
}
