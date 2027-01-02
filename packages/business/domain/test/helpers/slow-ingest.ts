import { spyOn } from 'bun:test';
import { FeedIngestService } from '../../src/services/feeds/FeedIngestService';

/**
 * Makes every feed write take `ms`, as on a starved host, without the wait: each
 * limit of 30 seconds or more still running that would have passed by then is up
 * before the write begins. Call the returned function when the test is over.
 */
export function slowIngest(ms: number): () => void {
  const running = new Map<unknown, { limit: number; up: () => void }>();
  const { setTimeout: start, clearTimeout: stop } = globalThis;
  const ingest = FeedIngestService.prototype.ingest;
  const spies = [
    spyOn(globalThis, 'setTimeout').mockImplementation(((
      up: (...args: unknown[]) => void,
      limit = 0,
      ...args: unknown[]
    ) => {
      const timer = start(up, limit, ...args);
      if (limit >= 30_000) running.set(timer, { limit, up: () => up(...args) });
      return timer;
    }) as unknown as typeof setTimeout),
    spyOn(globalThis, 'clearTimeout').mockImplementation(((timer?: Parameters<typeof stop>[0]) => {
      running.delete(timer);
      stop(timer);
    }) as typeof clearTimeout),
    spyOn(FeedIngestService.prototype, 'ingest').mockImplementation(async function (
      this: FeedIngestService,
      ...args: Parameters<typeof ingest>
    ) {
      for (const [timer, { limit, up }] of running) {
        if (limit > ms) continue;
        running.delete(timer);
        up();
      }
      return await ingest.apply(this, args);
    }),
  ];
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}
