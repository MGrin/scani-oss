import type { BrokerCode, BrokerRefusal, ParseResult } from '../types';
import {
  isDegiroAccount,
  isDegiroTransactions,
  parseDegiroAccount,
  unknownDegiroColumns,
} from './degiro';
import { type BrokerRows, type BrokerTable, readHeader, readTable } from './table';
import {
  isTradeRepublic,
  parseTradeRepublic,
  TRADE_REPUBLIC_COLUMNS,
  tradeRepublicId,
} from './trade-republic';
import { isTrading212, isTrading212Column, parseTrading212, trading212Id } from './trading212';

const BROKERS: Array<{
  code: BrokerCode;
  claims: (header: readonly string[]) => boolean;
  unknown: (header: readonly string[]) => string[];
  parse: (table: BrokerTable) => BrokerRows;
  /**
   * The id `parse` gives a row, from cells stored under their column names.
   * DEGIRO has none: no mapping could name its amount column, whose header is
   * blank, so none of its files was ever read as plain money.
   */
  idOf?: (raw: Readonly<Record<string, unknown>>) => string;
}> = [
  {
    code: 'trade-republic',
    claims: isTradeRepublic,
    unknown: (header) => header.filter((name) => name !== '' && !TRADE_REPUBLIC_COLUMNS.has(name)),
    parse: parseTradeRepublic,
    idOf: tradeRepublicId,
  },
  {
    code: 'trading212',
    claims: isTrading212,
    unknown: (header) => header.filter((name) => name !== '' && !isTrading212Column(name)),
    parse: parseTrading212,
    idOf: trading212Id,
  },
  {
    code: 'degiro',
    claims: isDegiroAccount,
    unknown: unknownDegiroColumns,
    parse: parseDegiroAccount,
  },
];

/**
 * For a broker whose file could once be read as plain money: what names a
 * stored row by its raw cells as `parseBrokerCsv` names it now, before the
 * `#2` of a repeated id. Null for a row of another file, or one it cannot name.
 */
export function brokerRowIds(
  code: string | null
): ((raw: Readonly<Record<string, unknown>>) => string | null) | null {
  const broker = BROKERS.find((known) => known.code === code);
  const idOf = broker?.idOf;
  if (!broker || !idOf) return null;
  return (raw) => {
    if (!broker.claims(Object.keys(raw))) return null;
    try {
      return idOf(raw);
    } catch {
      return null;
    }
  };
}

const refused = (brokerRefusal: BrokerRefusal): ParseResult => ({
  transactions: [],
  holdings: [],
  format: 'csv',
  bankTemplate: brokerRefusal.broker,
  warnings: [],
  broker: brokerRefusal.broker,
  brokerRefusal,
});

/**
 * A broker's own export, or null when the header is not one. A column nobody
 * has described could hold money or shares, so it refuses the whole file.
 */
export function parseBrokerCsv(content: string): ParseResult | null {
  const header = readHeader(content);
  if (isDegiroTransactions(header))
    return refused({ broker: 'degiro', reason: 'trades-only-file' });
  const broker = BROKERS.find(({ claims }) => claims(header));
  if (!broker) return null;
  const columns = broker.unknown(header);
  if (columns.length > 0) {
    return refused({ broker: broker.code, reason: 'unknown-columns', columns });
  }
  return {
    ...broker.parse(readTable(content)),
    holdings: [],
    format: 'csv',
    bankTemplate: broker.code,
    broker: broker.code,
  };
}
