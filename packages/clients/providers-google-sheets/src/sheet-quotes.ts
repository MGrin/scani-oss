/**
 * One token's line in the sheet: A the symbol, B its GOOGLEFINANCE price, C
 * when it was added, D the currency GOOGLEFINANCE gives for the same ticker.
 * D is what says what B is worth; a line from before D existed gets it here.
 */

import type { OutflowRateLimiter } from '@scani/rate-limiter';

export interface SheetQuote {
  price: string | undefined;
  /** As the sheet gives it, `GBX` for pence. */
  currency: string | undefined;
}

type Cells = { values?: unknown[][] | null };

/** The part of the Sheets client this file uses. */
export interface SheetValuesClient {
  spreadsheets: {
    values: {
      batchGet(args: {
        spreadsheetId: string;
        ranges: string[];
        valueRenderOption?: string;
      }): Promise<{ data: { valueRanges?: Cells[] | null } }>;
      batchUpdate(args: {
        spreadsheetId: string;
        requestBody: {
          valueInputOption: string;
          data: Array<{ range: string; values: string[][] }>;
        };
      }): Promise<unknown>;
    };
  };
}

interface SheetAccess {
  sheets: SheetValuesClient;
  spreadsheetId: string;
  limiter: Pick<OutflowRateLimiter, 'execute'>;
  /** How long GOOGLEFINANCE gets to answer a formula just written. */
  settleMs?: number;
}

/**
 * The currency formula for the ticker a price formula asks for, or null for
 * any other formula. Semicolon: a sheet takes it in every locale, and a comma
 * only where a comma is not the decimal sign.
 */
export function currencyFormulaFor(priceFormula: unknown): string | null {
  if (typeof priceFormula !== 'string') return null;
  const ticker = /^=GOOGLEFINANCE\("([^"]+)"\)$/i.exec(priceFormula.trim())?.[1];
  return ticker ? `=GOOGLEFINANCE("${ticker}";"currency")` : null;
}

/** The quotes of `rows`, in their order. Never writes over a filled cell. */
export async function readSheetQuotes(access: SheetAccess, rows: number[]): Promise<SheetQuote[]> {
  const quotes = await readQuotes(access, rows);
  const bare = rows.filter((_, i) => quotes[i]?.price && !quotes[i]?.currency);
  if (bare.length === 0 || !(await addCurrencyFormulas(access, bare))) return quotes;

  await new Promise((resolve) => setTimeout(resolve, access.settleMs ?? 2000));
  const again = await readQuotes(access, bare);
  return rows.map((row, i) => again[bare.indexOf(row)] ?? quotes[i] ?? EMPTY);
}

const EMPTY: SheetQuote = { price: undefined, currency: undefined };

async function readQuotes(access: SheetAccess, rows: number[]): Promise<SheetQuote[]> {
  const lines = await readRanges(
    access,
    rows.map((row) => `B${row}:D${row}`)
  );
  return lines.map((line) => ({ price: text(line?.[0]), currency: text(line?.[2]) }));
}

async function addCurrencyFormulas(access: SheetAccess, rows: number[]): Promise<boolean> {
  const formulas = await readRanges(
    access,
    rows.map((row) => `B${row}`),
    'FORMULA'
  );
  const data = rows.flatMap((row, i) => {
    const formula = currencyFormulaFor(formulas[i]?.[0]);
    return formula ? [{ range: `D${row}`, values: [[formula]] }] : [];
  });
  if (data.length === 0) return false;
  await access.limiter.execute(async () =>
    access.sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: access.spreadsheetId,
      requestBody: { valueInputOption: 'USER_ENTERED', data },
    })
  );
  return true;
}

/** The first line of each range, in the order asked. */
async function readRanges(
  { sheets, spreadsheetId, limiter }: SheetAccess,
  ranges: string[],
  valueRenderOption?: string
): Promise<Array<unknown[] | undefined>> {
  const response = await limiter.execute(async () =>
    sheets.spreadsheets.values.batchGet({
      spreadsheetId,
      ranges,
      ...(valueRenderOption ? { valueRenderOption } : {}),
    })
  );
  return ranges.map((_, i) => response.data.valueRanges?.[i]?.values?.[0]);
}

function text(cell: unknown): string | undefined {
  const value = cell == null ? '' : String(cell).trim();
  return value === '' ? undefined : value;
}
