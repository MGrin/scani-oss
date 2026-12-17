export function formatAccountCashFundingAmount(value: string, language: string): string {
  if (value.length > 8192 || !/^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(value) || value === '-0')
    throw new Error('Invalid funding amount.');
  const negative = value.startsWith('-');
  const [integer = '0', fraction] = value.replace('-', '').split('.');
  const format = new Intl.NumberFormat(language, { maximumFractionDigits: 0 });
  const rendered = format.format(BigInt(integer));
  const signParts = format.formatToParts(-1n);
  const first = signParts.findIndex((p) => p.type === 'integer');
  const prefix = negative
    ? signParts
        .slice(0, first)
        .map((p) => p.value)
        .join('')
    : '';
  if (!fraction) return prefix + rendered;
  const decimal =
    new Intl.NumberFormat(language).formatToParts(1.1).find((p) => p.type === 'decimal')?.value ??
    '.';
  const glyphs = Array.from({ length: 10 }, (_, digit) =>
    new Intl.NumberFormat(language, { useGrouping: false }).format(digit)
  );
  return (
    prefix +
    rendered +
    decimal +
    [...fraction].map((digit) => glyphs[digit.charCodeAt(0) - 48]).join('')
  );
}
