export type TtlCache = {
  get<T>(key: string, load: () => Promise<T>): Promise<T>;
  size(): number;
};

export function createTtlCache(ttlMs: number, now: () => number = Date.now): TtlCache {
  const store = new Map<string, { expires: number; value: unknown }>();
  const inflight = new Map<string, Promise<unknown>>();

  return {
    size() {
      return store.size;
    },
    async get<T>(key: string, load: () => Promise<T>): Promise<T> {
      const hit = store.get(key);
      if (hit && hit.expires > now()) return hit.value as T;
      const pending = inflight.get(key);
      if (pending) return pending as Promise<T>;
      const promise = load()
        .then((value) => {
          store.set(key, { expires: now() + ttlMs, value });
          if (store.size > 200) {
            const oldest = store.keys().next().value;
            if (oldest !== undefined) store.delete(oldest);
          }
          return value;
        })
        .finally(() => {
          inflight.delete(key);
        });
      inflight.set(key, promise);
      return promise as Promise<T>;
    },
  };
}

/** Cap how many NEAR or Solana RPC calls a warm instance runs at once. */
export function createLimiter(max: number): <T>(run: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async function limit<T>(run: () => Promise<T>): Promise<T> {
    if (active >= max) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
    active += 1;
    try {
      return await run();
    } finally {
      active -= 1;
      waiters.shift()?.();
    }
  };
}
