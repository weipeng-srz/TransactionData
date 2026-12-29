// Each completed quote frees a slot immediately, even between planning ticks.
// The scheduler handles failures per stock and retries only after a fresh plan.
export function createStockQueue(collect) {
  const active = new Map();
  const attempted = new Map();
  let sequence = 0;
  let waiting = [];

  function fill() {
    while (active.size < 6 && waiting.length) {
      const stock = waiting.shift();
      attempted.set(stock, ++sequence);
      const task = collect(stock).finally(() => {
        active.delete(stock);
        fill();
      });
      active.set(stock, task);
    }
  }

  return {
    async plan(read) {
      // A request can finish while the planner is reading an older snapshot.
      // Never resubmit such a stock from that plan, even if it is already idle.
      const started = sequence;
      const busy = new Set(active.keys());
      const result = await read();
      const order = key => attempted.get(key) ?? 0;
      waiting = [...new Set(result.due)].filter(key => !busy.has(key) && order(key) <= started)
        .sort((a, b) => order(a) - order(b));
      fill();
      return result;
    },
    async drain() {
      while (active.size) await Promise.race(active.values());
    },
  };
}
