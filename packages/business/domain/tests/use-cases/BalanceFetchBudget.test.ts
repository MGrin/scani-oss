import { describe, expect, test } from 'bun:test';
import { BalanceFetchBudget } from '../../src/use-cases/balance-fetch-budget';

const MINUTE = 60_000;

describe('BalanceFetchBudget', () => {
  test('a provider without its own limit gets 30 seconds', () => {
    expect(new BalanceFetchBudget().limitFor()).toBe(30_000);
  });

  test('a provider gets the limit it asks for, shorter or longer', () => {
    const budget = new BalanceFetchBudget();
    expect(budget.limitFor(20)).toBe(20);
    expect(budget.limitFor(6 * MINUTE)).toBe(6 * MINUTE);
  });

  test('fast answers use up nothing', () => {
    const budget = new BalanceFetchBudget(5 * MINUTE);
    for (let i = 0; i < 100; i++) budget.spend(29_000);
    expect(budget.limitFor(5 * MINUTE)).toBe(5 * MINUTE);
  });

  test('an outage across many accounts stays inside the 30-minute step', () => {
    const budget = new BalanceFetchBudget();
    let waitedMs = 0;
    for (let i = 0; i < 20; i++) {
      const limit = budget.limitFor(7 * MINUTE);
      expect(limit).toBeGreaterThanOrEqual(30_000);
      budget.spend(limit);
      waitedMs += limit;
    }
    expect(waitedMs).toBe(25 * MINUTE);
  });
});
