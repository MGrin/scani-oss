import { describe, expect, it } from 'bun:test';
import { currencyFormulaFor, readSheetQuotes, type SheetValuesClient } from '../src/sheet-quotes';

/** A sheet whose formulas answer from `answers`, as GOOGLEFINANCE would. */
function sheetOf(cells: Record<string, string>, answers: Record<string, string> = {}) {
  const writes: string[] = [];
  const shown = (cell: string) => {
    const content = cells[cell] ?? '';
    return content.startsWith('=') ? (answers[content] ?? '#N/A') : content;
  };
  const sheets: SheetValuesClient = {
    spreadsheets: {
      values: {
        async batchGet({ ranges, valueRenderOption }) {
          const valueRanges = ranges.map((range) => {
            const row = /\d+/.exec(range)?.[0];
            const columns = range.includes(':') ? ['B', 'C', 'D'] : ['B'];
            const line = columns.map((column) =>
              valueRenderOption === 'FORMULA'
                ? (cells[`${column}${row}`] ?? '')
                : shown(`${column}${row}`)
            );
            // The API leaves out trailing blanks, and the line when all are.
            while (line.at(-1) === '') line.pop();
            return line.length > 0 ? { values: [line] } : {};
          });
          return { data: { valueRanges } };
        },
        async batchUpdate({ requestBody }) {
          for (const { range, values } of requestBody.data) {
            writes.push(range);
            cells[range] = values[0]?.[0] ?? '';
          }
        },
      },
    },
  };
  const limiter = { execute: async <T>(fn: () => Promise<T>) => fn() };
  return { writes, access: { sheets, spreadsheetId: 'sheet', limiter, settleMs: 0 } };
}

const PRICE = '=GOOGLEFINANCE("LON:FOO")';
const CURRENCY = '=GOOGLEFINANCE("LON:FOO";"currency")';

describe('currencyFormulaFor', () => {
  it('asks for the currency of the ticker the price is for', () => {
    expect(currencyFormulaFor(PRICE)).toBe(CURRENCY);
  });
  it.each(['12.5', '', undefined, '=A1*2'])('has none for %p', (cell) => {
    expect(currencyFormulaFor(cell)).toBeNull();
  });
});

describe('readSheetQuotes', () => {
  it('reads price and currency without writing', async () => {
    const { access, writes } = sheetOf({ B2: '250', C2: 'then', D2: 'GBX', B3: '7', D3: 'USD' });
    expect(await readSheetQuotes(access, [3, 2])).toEqual([
      { price: '7', currency: 'USD' },
      { price: '250', currency: 'GBX' },
    ]);
    expect(writes).toEqual([]);
  });

  it('gives an older line its currency, and keeps the order', async () => {
    const { access, writes } = sheetOf(
      { B2: '7', D2: 'USD', B5: PRICE, C5: 'then' },
      { [PRICE]: '250', [CURRENCY]: 'GBX' }
    );
    expect(await readSheetQuotes(access, [2, 5])).toEqual([
      { price: '7', currency: 'USD' },
      { price: '250', currency: 'GBX' },
    ]);
    expect(writes).toEqual(['D5']);
  });

  it('leaves a line alone whose price is not one of our formulas', async () => {
    const { access, writes } = sheetOf({ B2: '12.5' });
    expect(await readSheetQuotes(access, [2])).toEqual([{ price: '12.5', currency: undefined }]);
    expect(writes).toEqual([]);
  });
});
