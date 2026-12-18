/** Storage, clock and logging interfaces. Everything in core is injected so it can be tested. */

export interface KvSetOptions {
  /** Best-effort TTL. Never relied on for correctness (Forge may not sweep expired keys immediately). */
  ttlSeconds?: number;
}

export interface KvListEntry<T> {
  key: string;
  value: T;
}

/**
 * Minimal key/value contract used by Wide Awake.
 *
 * Forge adapter: `@forge/kvs`. Tests and the browser mock provide in-memory implementations.
 */
export interface KvStore {
  get<T>(key: string): Promise<T | undefined>;
  set<T>(key: string, value: T, options?: KvSetOptions): Promise<void>;
  /**
   * Sets the key only if it does not exist. Atomic at the storage layer.
   * Returns true when this call created the key, false when it already existed.
   */
  setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** Returns every entry whose key starts with `prefix`, following pagination. */
  list<T>(prefix: string): Promise<Array<KvListEntry<T>>>;
  /** Writes several keys. Forge adapter makes this atomic via a KVS transaction. */
  setMany(entries: Array<{ key: string; value: unknown }>): Promise<void>;
}

export interface Clock {
  now(): number;
}

export interface IdGenerator {
  next(prefix?: string): string;
}

export interface Random {
  /** Must return a number in [0, 1). */
  next(): number;
}

export interface Logger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

export function isoNow(clock: Clock): string {
  return new Date(clock.now()).toISOString();
}

/** Small deterministic PRNG for tests and the mock. */
export function seededRandom(seed: number): Random {
  let state = (seed >>> 0) || 0x9e3779b9;
  return {
    next() {
      // xorshift32
      state ^= state << 13;
      state >>>= 0;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state / 0x1_0000_0000;
    },
  };
}

export function counterIds(prefix = 'id'): IdGenerator {
  let n = 0;
  return {
    next(p = prefix) {
      n += 1;
      return `${p}-${n}`;
    },
  };
}

export const silentLogger: Logger = {
  info() {},
  warn() {},
  error() {},
};
