/** Run `fn` over `items` with at most `limit` in flight. `fn` handles its own errors; one that throws rejects the whole run. */
export async function eachLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(limit, 1), items.length) }, worker));
}

/** Group rows, keeping their order, so work on one customer stays in sequence while customers run side by side. */
export function groupBy<T>(items: readonly T[], key: (item: T) => string): T[][] {
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const k = key(it);
    const g = groups.get(k);
    if (g) g.push(it);
    else groups.set(k, [it]);
  }
  return [...groups.values()];
}

/** How many customers are settled or reconciled at once, per environment. */
export const DEFAULT_CONCURRENCY = 8;
