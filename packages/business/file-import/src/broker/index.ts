import type { BrokerCode, BrokerRefusal, ParseResult } from '../types';
import {
  isDegiroAccount,
  isDegiroTransactions,
  parseDegiroAccount,
  unknownDegiroColumns,
} from './degiro';
import { type BrokerRows, type BrokerTable, readHeader, readTable } from './table';
import { isTradeRepublic, parseTradeRepublic, TRADE_REPUBLIC_COLUMNS } from './trade-republic';
import { isTrading212, isTrading212Column, parseTrading212 } from './trading212';

const BROKERS: Array<{
  code: BrokerCode;
  claims: (header: readonly string[]) => boolean;
  unknown: (header: readonly string[]) => string[];
  parse: (table: BrokerTable) => BrokerRows;
}> = [
  {
    code: 'trade-republic',
    claims: isTradeRepublic,
    unknown: (header) => header.filter((name) => name !== '' && !TRADE_REPUBLIC_COLUMNS.has(name)),
    parse: parseTradeRepublic,
  },
  {
    code: 'trading212',
    claims: isTrading212,
    unknown: (header) => header.filter((name) => name !== '' && !isTrading212Column(name)),
    parse: parseTrading212,
  },
  {
    code: 'degiro',
    claims: isDegiroAccount,
    unknown: unknownDegiroColumns,
    parse: parseDegiroAccount,
  },
];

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
