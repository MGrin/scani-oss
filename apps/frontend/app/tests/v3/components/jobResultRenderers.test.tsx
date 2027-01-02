import '../../i18n-preload';

import { describe, expect, test } from 'bun:test';
import i18n from 'i18next';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';
import { ExchangeImportResult } from '@/v3/components/jobs/ExchangeImportResult';
import { FileImportResult } from '@/v3/components/jobs/FileImportResult';
import { GenericJobResult } from '@/v3/components/jobs/GenericJobResult';
import { WalletImportConfirmResult } from '@/v3/components/jobs/WalletImportConfirmResult';
import { WalletImportResult } from '@/v3/components/jobs/WalletImportResult';
import { resolveV3ReviewRenderer } from '@/v3/lib/job-result';

/**
 * The job-result renderers, on the branches a static render can reach — the
 * ones that mount no tRPC hook. Everything behind a mutation (the wallet
 * picker, the currency prompt, the pre-review holdings table) has its rules in
 * `tests/v3/lib/`, where they are pure and assertable without a DOM.
 */

function render(node: ReactNode): string {
  return renderToStaticMarkup(<StaticRouter location="/jobs/job-1">{node}</StaticRouter>);
}

describe('the v3 registry', () => {
  test('owns every entry rather than delegating any of them', () => {
    // SC-320 slice 6: `job-result.tsx` was the last v3 file importing from v2,
    // and the import survived as long as ONE entry was still delegated.
    for (const kind of [
      'wallet-import',
      'wallet-import-confirm',
      'exchange-import',
      'screenshot-parse',
      'file-import',
      'document-parse',
      'manual-holdings-create',
    ]) {
      expect(resolveV3ReviewRenderer(kind).kind).toBe(kind);
    }
  });

  test('an unknown job kind lands on the fallback rather than throwing', () => {
    expect(resolveV3ReviewRenderer('holding-price-update').kind).toBe('__fallback__');
    expect(resolveV3ReviewRenderer('a-kind-shipped-tomorrow').kind).toBe('__fallback__');
  });
});

describe('ExchangeImportResult', () => {
  test('offers the way to the holdings even when nothing was imported', () => {
    // v2 gates the link on `tokensImported > 0`, so an account that connected
    // and reported no balances — the case its own copy calls normal — leaves
    // the reader on two zeroes with nowhere to go.
    const html = render(
      <ExchangeImportResult result={{ accountsCreated: 2, tokensImported: 0, errors: [] }} />
    );
    expect(html).toContain('View holdings');
    expect(html).toContain('connected and the provider returned no balances');
  });

  test('names what was cut from a truncated error list', () => {
    const errors = Array.from({ length: 13 }, (_, i) => ({ error: `failure ${i}` }));
    const html = render(<ExchangeImportResult result={{ tokensImported: 0, errors }} />);
    expect(html).toContain('13 accounts could not be read');
    expect(html).toContain('failure 9');
    expect(html).not.toContain('failure 10');
    // v2 slices to a cap and says nothing about the remainder, so the header
    // count and the list silently disagree.
    expect(html).toContain('and 3 more');
  });
});

describe('GenericJobResult', () => {
  test('a missing payload is stated, not rendered as an empty result', () => {
    expect(render(<GenericJobResult result={null} />)).toContain('without a result payload');
  });

  test('renders payload field names as field names', () => {
    // v2 runs them through a regex that produces "Accounts Created" — English
    // manufactured for a payload nobody has read, and untranslatable.
    const html = render(<GenericJobResult result={{ accountsCreated: 4 }} />);
    expect(html).toContain('accountsCreated');
    expect(html).not.toContain('Accounts Created');
  });

  test('a fractional stat is not rounded away to zero', () => {
    expect(render(<GenericJobResult result={{ ratio: 0.00007 }} />)).toContain('0.00007');
  });

  /**
   * SC-428. `transaction-import` lands on this renderer, and an import's
   * warnings are the only place it says why the history it just wrote is
   * short. They were in the payload and reachable only by opening the raw-JSON
   * disclosure, which is not a place a reader looks.
   */
  test('renders the run warnings rather than leaving them in the raw payload', () => {
    const html = render(
      <GenericJobResult
        result={{
          transactions: 12,
          warnings: ['binance: a run with no start date reaches 5 years back and no further'],
        }}
      />
    );
    expect(html).toContain('reaches 5 years back');
    expect(html).toContain('1 thing worth knowing');
    // Under its own heading. A warning is not a failure, and a run that
    // finished cleanly must not read as one.
    expect(html).not.toContain('error');
  });

  /**
   * SC-434, and it is the whole ticket in one render. Before this, the
   * heading said "1 замечание" and the sentence under it said "a run with no
   * start date reaches 5 years back" — chrome translated, content not.
   *
   * The language is changed for the length of one render and put back in a
   * `finally`, because `bun test` runs every file in ONE process and i18next's
   * instance is global: a leaked `ru` would render every later test's
   * assertions in Russian (the SC-448 hazard, on a different singleton).
   */
  test('a keyed warning reaches a Russian reader in Russian', async () => {
    const before = i18n.language;
    try {
      await i18n.changeLanguage('ru');
      const html = render(
        <GenericJobResult
          result={{
            transactions: 12,
            warnings: ['binance: a run with no start date reaches 5 years back and no further'],
            warningDetails: [
              {
                key: 'v3.jobs.notices.providerHorizon',
                params: { provider: 'binance', durationCount: 5, durationUnit: 'year' },
                text: 'binance: a run with no start date reaches 5 years back and no further',
              },
            ],
          }}
        />
      );
      // Everything above the raw-payload disclosure, which quotes the stored
      // English verbatim on purpose and would satisfy a whole-document
      // negative assertion by itself.
      const rendered = html.slice(0, html.indexOf('<details'));
      expect(rendered).toContain('замечание');
      expect(rendered).toContain('5 лет');
      expect(rendered).not.toContain('reaches 5 years back');
    } finally {
      await i18n.changeLanguage(before);
    }
  });

  /**
   * The other half of the same render, and the reason the English text
   * travels beside the key: a result stored before any of this — 182 rows of
   * it — has no `warningDetails`, and must still say what it always said.
   */
  test('a stored row with no keys still renders its English to a Russian reader', async () => {
    const before = i18n.language;
    try {
      await i18n.changeLanguage('ru');
      const html = render(
        <GenericJobResult
          result={{ warnings: ['Failed to resolve token identity evm:1:0xabc: upstream 429'] }}
        />
      );
      expect(html).toContain('Failed to resolve token identity');
    } finally {
      await i18n.changeLanguage(before);
    }
  });

  test('a run with only warnings is not "nothing to show"', () => {
    const html = render(
      <GenericJobResult result={{ warnings: ['bitstamp: the txid lookup capped'] }} />
    );
    expect(html).not.toContain('carried no fields we can show');
  });

  test('a clean run shows no warnings block at all', () => {
    expect(render(<GenericJobResult result={{ transactions: 3 }} />)).not.toContain(
      'worth knowing'
    );
  });
});

describe('FileImportResult', () => {
  const SUMMARY = {
    format: 'csv',
    accountId: 'acc-1',
    transactionCount: 0,
    observationCount: 2,
    holdingsCreated: ['h1'],
    holdingsTouched: [
      {
        holdingId: 'h1',
        symbol: 'BTC',
        name: 'Bitcoin',
        transactionCount: 0,
        closingBalance: '0.00007715',
      },
    ],
    warnings: [],
  };

  test('a sub-cent closing balance is not reported as zero', () => {
    // v2 renders this through `formatCurrency(balance, 'BTC')` at two decimals
    // — `BTC 0.00`, the position stated as empty on the screen that exists to
    // confirm it (SC-184).
    const html = render(<FileImportResult result={SUMMARY} jobId="job-1" />);
    expect(html).toContain('0.00007715');
  });

  test('a positions-only import is not headed "nothing was written"', () => {
    // v2 titles any run with zero transactions "No transactions were imported"
    // under a warning triangle, including one that created a holding and
    // recorded two balance anchors — which is what a positions export is.
    const html = render(<FileImportResult result={SUMMARY} jobId="job-1" />);
    expect(html).toContain('File imported');
    expect(html).not.toContain('Nothing was written');
  });

  /**
   * SC-1527, measured as a new user on a plain `date,description,amount,currency`
   * CSV: the summary read "Balance anchors 0" — an internal term, counting
   * nothing — and the one warning on the page was "Column mapping detected by
   * AI", a statement that the import worked as designed.
   */
  const TRANSACTIONS_ONLY = {
    ...SUMMARY,
    transactionCount: 3,
    observationCount: 0,
    holdingsTouched: [{ ...SUMMARY.holdingsTouched[0], transactionCount: 3 }],
    warnings: ['Column mapping detected by AI'],
  };

  test('no internal "balance anchors" wording, and no row counting zero of them', () => {
    const html = render(<FileImportResult result={TRANSACTIONS_ONLY} jobId="job-1" />);
    expect(html).not.toContain('anchor');
    expect(html).not.toContain('Balances recorded');
  });

  test('a file whose rows were all here already says that it added none (SCANI-144)', () => {
    const html = render(
      <FileImportResult result={{ ...TRANSACTIONS_ONLY, newTransactionCount: 0 }} jobId="job-1" />
    );
    expect(html).toContain('New transactions');
    expect(html).toContain('already here, so none was added');
  });

  test('a file with some new rows gives their number and no such sentence', () => {
    const html = render(
      <FileImportResult result={{ ...TRANSACTIONS_ONLY, newTransactionCount: 2 }} jobId="job-1" />
    );
    expect(html).toContain('New transactions');
    expect(html).not.toContain('none was added');
  });

  test('a result from before the count, or with no transactions, claims nothing about new ones', () => {
    for (const result of [TRANSACTIONS_ONLY, { ...SUMMARY, newTransactionCount: 0 }]) {
      const html = render(<FileImportResult result={result} jobId="job-1" />);
      expect(html).not.toContain('New transactions');
      expect(html).not.toContain('none was added');
    }
  });

  test('a balance the statement gave is counted in plain words', () => {
    const html = render(<FileImportResult result={SUMMARY} jobId="job-1" />);
    expect(html).not.toContain('anchor');
    expect(html).toContain('Balances recorded');
  });

  test('the format row names CAMT.053 the way the upload form does (SC-1726)', () => {
    const html = render(
      <FileImportResult result={{ ...SUMMARY, format: 'camt053' }} jobId="job-1" />
    );
    expect(html).toContain('CAMT.053');
    expect(html).not.toContain('CAMT053');
  });

  test('an AI-matched column mapping is stated as a fact, not listed as a warning', () => {
    const html = render(<FileImportResult result={TRANSACTIONS_ONLY} jobId="job-1" />);
    expect(html).not.toContain('Column mapping detected by AI');
    expect(html).not.toContain('1 warning');
    expect(html).toContain('Matched automatically');
  });

  test('a real warning beside it is still a warning', () => {
    const html = render(
      <FileImportResult
        result={{
          ...TRANSACTIONS_ONLY,
          warnings: ['Column mapping detected by AI', 'row 4 skipped'],
        }}
        jobId="job-1"
      />
    );
    expect(html).toContain('1 warning');
    expect(html).toContain('row 4 skipped');
  });

  /**
   * SC-1736, measured at 390x844: "From these rows. Set the real balance if it
   * held money before" sat in the row's delta slot, under the figure, where the
   * zone never wraps. It ran past the card edge and cut the amount beside it.
   * The note now wraps in the identity zone, so the nearest zone class before
   * it is the wrapping one, not the value zone's `whitespace-nowrap`.
   */
  test('the "from these rows" note wraps beside the label, not under the figure (SC-1736)', () => {
    const html = render(
      <FileImportResult
        result={{
          ...TRANSACTIONS_ONLY,
          holdingsTouched: [
            {
              holdingId: 'h1',
              symbol: 'EUR',
              name: 'Euro',
              transactionCount: 26,
              closingBalance: null,
              rowsBalance: '2202.94',
              balanceFrom: 'imported-rows',
            },
          ],
        }}
        jobId="job-1"
      />
    );
    const note = html.indexOf('Balance from these rows');
    expect(note).toBeGreaterThan(-1);
    expect(html.lastIndexOf('text-pretty', note)).toBeGreaterThan(
      html.lastIndexOf('whitespace-nowrap', note)
    );
    expect(html).toContain('2,202.94');
  });

  test('a payload it cannot read is stated rather than rendered as zeroes', () => {
    expect(render(<FileImportResult result={{ nope: 1 }} jobId="job-1" />)).toContain(
      'without a result we can read'
    );
  });
});

describe('WalletImportResult', () => {
  test('a review payload with no candidate list says so instead of showing a zero', () => {
    // Falling through to the imported branch here is what told someone holding
    // 2,766 tokens that a provider had rejected their balance fetch (SC-145).
    const html = render(
      <WalletImportResult
        result={{ needsReview: true, candidateCount: 2766, chainsDetected: 4 }}
        jobId="job-1"
      />
    );
    expect(html).toContain('The detected list is not here');
    expect(html).toContain('2,766');
    expect(html).toContain('Import this wallet again');
  });

  test('a discarded import says nothing was written', () => {
    const html = render(
      <WalletImportResult result={{ needsReview: true }} jobId="job-1" reviewOutcome="discarded" />
    );
    expect(html).toContain('Nothing from this wallet was written');
  });
});

describe('WalletImportConfirmResult', () => {
  test('says what was written, what was not, and leads to the holdings', () => {
    const html = render(
      <WalletImportConfirmResult
        result={{
          accountsCreated: 1,
          holdingsCreated: 2766,
          errors: [{ chainId: 'x', chainName: 'Unknown', error: 'Failed to import ABC' }],
        }}
      />
    );
    expect(html).toContain('Wallet imported');
    expect(html).toContain('2,766');
    expect(html).toContain('1 part was not imported');
    expect(html).toContain('Failed to import ABC');
    expect(html).toContain('View holdings');
  });
});
