const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const EXTRA_WAIT_MS = 15 * 60 * 1000;

/**
 * How long one run of the hourly exchange sync may wait for each account.
 *
 * A provider may ask for longer than the default. The time past the default
 * comes from one allowance for the whole run: accounts are read one after
 * another, so during a provider's outage a few long waits would otherwise pass
 * the step's own 30-minute limit. Once it is spent, every account still gets
 * the default.
 */
export class BalanceFetchBudget {
  constructor(private extraMs = EXTRA_WAIT_MS) {}

  limitFor(providerTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS): number {
    return Math.min(providerTimeoutMs, DEFAULT_FETCH_TIMEOUT_MS + this.extraMs);
  }

  spend(elapsedMs: number): void {
    const extra = Math.max(0, elapsedMs - DEFAULT_FETCH_TIMEOUT_MS);
    this.extraMs = Math.max(0, this.extraMs - extra);
  }
}
