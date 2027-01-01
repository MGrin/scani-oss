import { describe, expect, it } from 'bun:test';
import { parseIbCsvStatement } from '../src/ib-csv-parser';

const IB_CSV_SAMPLE = `Statement,Header,Field Name,Field Value
Statement,Data,BrokerName,Interactive Brokers LLC
Statement,Data,BrokerAddress,"Two Pickwick Plaza, Greenwich, CT 06830"
Statement,Data,Title,Activity Statement
Statement,Data,Period,"April 15, 2026"
Account Information,Header,Field Name,Field Value
Account Information,Data,Name,Test User
Account Information,Data,Account,U1234567
Account Information,Data,Base Currency,USD
Open Positions,Header,DataDiscriminator,Asset Category,Currency,Symbol,Quantity,Mult,Cost Price,Cost Basis,Close Price,Value,Unrealized P/L,Code
Open Positions,Data,Summary,Stocks,CAD,XEQT,200.1234,1,30,6003.702,40,8004.94,2001.234,
Open Positions,Data,Summary,Stocks,CAD,XUU,100.5678,1,50,5028.39,60,6034.07,1005.678,
Open Positions,Total,,Stocks,CAD,,,,,11032.092,,14039.01,3006.912,
Open Positions,Data,Summary,Stocks,USD,AAPL,10.1234,1,200,2024.68,250,2530.85,506.17,
Open Positions,Data,Summary,Stocks,USD,AMZN,2,1,150,300,200,400,100,
Open Positions,Data,Summary,Stocks,USD,VOO,10.4321,1,500,5216.05,600,6259.26,1043.21,
Open Positions,Total,,Stocks,USD,,,,,7540.73,,9190.11,1649.38,
Cash Report,Header,Currency Summary,Currency,Total,Securities,Futures,Month to Date,Year to Date,
Cash Report,Data,Ending Cash,Base Currency Summary,12363.212345678,12363.212345678,0,,,
Cash Report,Data,Ending Cash,CAD,25.123456789,25.123456789,0,,,
Cash Report,Data,Ending Cash,USD,12345.123456789,12345.123456789,0,,,`;

describe('parseIbCsvStatement', () => {
  it('should extract stock positions from Open Positions section', () => {
    const result = parseIbCsvStatement(IB_CSV_SAMPLE);
    expect(result.format).toBe('ib-csv');

    const xeqt = result.holdings.find((h) => h.symbol === 'XEQT');
    expect(xeqt).toBeDefined();
    expect(xeqt!.balance).toBe('200.1234');

    const aapl = result.holdings.find((h) => h.symbol === 'AAPL');
    expect(aapl).toBeDefined();
    expect(aapl!.balance).toBe('10.1234');
  });

  it('should extract all stock symbols', () => {
    const result = parseIbCsvStatement(IB_CSV_SAMPLE);
    const symbols = result.holdings
      .filter((h) => !h.notes?.includes('cash'))
      .map((h) => h.symbol)
      .sort();
    expect(symbols).toEqual(['AAPL', 'AMZN', 'VOO', 'XEQT', 'XUU']);
  });

  it('should extract cash balances per currency', () => {
    const result = parseIbCsvStatement(IB_CSV_SAMPLE);

    const usdCash = result.holdings.find((h) => h.symbol === 'USD');
    expect(usdCash).toBeDefined();
    expect(Number(usdCash!.balance)).toBeCloseTo(12345.123, 2);

    const cadCash = result.holdings.find((h) => h.symbol === 'CAD');
    expect(cadCash).toBeDefined();
    expect(Number(cadCash!.balance)).toBeCloseTo(25.12, 2);
  });

  it('should skip Total and Base Currency Summary rows', () => {
    const result = parseIbCsvStatement(IB_CSV_SAMPLE);
    // Should not have "Base Currency Summary" as a holding
    const baseSummary = result.holdings.find((h) => h.symbol === 'Base Currency Summary');
    expect(baseSummary).toBeUndefined();
  });

  it('should set confidence to 1.0 for all holdings', () => {
    const result = parseIbCsvStatement(IB_CSV_SAMPLE);
    for (const h of result.holdings) {
      expect(h.confidence).toBe(1.0);
    }
  });

  it('should have no transactions (IB CSV is not a transaction log)', () => {
    const result = parseIbCsvStatement(IB_CSV_SAMPLE);
    expect(result.transactions).toHaveLength(0);
  });

  it('should handle empty content', () => {
    const result = parseIbCsvStatement('');
    expect(result.holdings).toHaveLength(0);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  // SC-1529: the positions are what the account held when the period ended.
  it('reports its positions dated at the end of the period it names', () => {
    const result = parseIbCsvStatement(IB_CSV_SAMPLE);
    expect(result.positions?.asOf).toEqual(new Date('2026-04-15T23:59:59.999Z'));
    expect(result.positions?.securities.map((s) => s.symbol)).toEqual([
      'XEQT',
      'XUU',
      'AAPL',
      'AMZN',
      'VOO',
    ]);
    expect(result.positions?.cash).toEqual([
      { currency: 'CAD', balance: '25.123456789' },
      { currency: 'USD', balance: '12345.123456789' },
    ]);
  });

  it('dates a ranged period by its last day', () => {
    const ranged = IB_CSV_SAMPLE.replace(
      'Statement,Data,Period,"April 15, 2026"',
      'Statement,Data,Period,"January 1, 2026 - March 31, 2026"'
    );
    expect(parseIbCsvStatement(ranged).positions?.asOf).toEqual(
      new Date('2026-03-31T23:59:59.999Z')
    );
  });

  it('leaves the positions undated when the statement names no period', () => {
    const undated = IB_CSV_SAMPLE.replace('Statement,Data,Period,"April 15, 2026"\n', '');
    expect(parseIbCsvStatement(undated).positions?.asOf).toBeNull();
  });

  it('names a position it does not import because it is not a stock', () => {
    const option = `${IB_CSV_SAMPLE}\nOpen Positions,Data,Summary,Equity and Index Options,USD,AAPL 260116C00250000,1,100,5,500,6,600,100,`;
    const result = parseIbCsvStatement(option);
    expect(result.positions?.securities).toHaveLength(5);
    expect(result.warnings).toContain(
      'Open Positions: AAPL 260116C00250000 (Equity and Index Options) is not a stock, so it was not imported'
    );
  });
});
