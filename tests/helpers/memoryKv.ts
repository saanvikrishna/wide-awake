/**
 * In-memory KvStore for tests with optional fault injection, deep-clone semantics,
 * TTL support tied to a logical clock, and atomic setIfAbsent.
 */

import type { KvListEntry, KvSetOptions, KvStore } from '@core/store';

export type KvOp = 'get' | 'set' | 'setIfAbsent' | 'delete' | 'list' | 'setMany';

export type ChaosHook = (op: KvOp, key: string, callIndex: number) => Error | void;

interface StoredEntry {
  value: string;
  expiresAt?: number;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface MemoryKvStats {
  ops: Record<KvOp, number>;
  failures: Record<KvOp, number>;
}

export class MemoryKvStore implements KvStore {
  private data = new Map<string, StoredEntry>();
  private faults: Array<{ op: KvOp; remaining: number; match?: RegExp; message?: string }> = [];
  private stats: MemoryKvStats = {
    ops: { get: 0, set: 0, setIfAbsent: 0, delete: 0, list: 0, setMany: 0 },
    failures: { get: 0, set: 0, setIfAbsent: 0, delete: 0, list: 0, setMany: 0 },
  };
  private clockNow: () => number;
  chaos: ChaosHook | null = null;

  constructor(now: () => number = () => Date.now()) {
    this.clockNow = now;
  }

  /** Fail the next `count` calls of `op` (optionally only keys matching `match`). */
  failNext(op: KvOp, count = 1, options: { match?: RegExp; message?: string } = {}): void {
    this.faults.push({ op, remaining: count, ...(options.match ? { match: options.match } : {}), ...(options.message ? { message: options.message } : {}) });
  }

  clearFaults(): void {
    this.faults = [];
    this.chaos = null;
  }

  resetStats(): void {
    this.stats = {
      ops: { get: 0, set: 0, setIfAbsent: 0, delete: 0, list: 0, setMany: 0 },
      failures: { get: 0, set: 0, setIfAbsent: 0, delete: 0, list: 0, setMany: 0 },
    };
  }

  getStats(): MemoryKvStats {
    return clone(this.stats);
  }

  private checkFault(op: KvOp, key: string): void {
    this.stats.ops[op] += 1;
    for (const fault of this.faults) {
      if (fault.op !== op || fault.remaining <= 0) continue;
      if (fault.match && !fault.match.test(key)) continue;
      fault.remaining -= 1;
      this.stats.failures[op] += 1;
      throw new Error(fault.message ?? `Injected ${op} failure for ${key}`);
    }
    if (this.chaos) {
      const error = this.chaos(op, key, this.stats.ops[op]);
      if (error) {
        this.stats.failures[op] += 1;
        throw error;
      }
    }
  }

  private readEntry(key: string): StoredEntry | undefined {
    const entry = this.data.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && entry.expiresAt <= this.clockNow()) {
      this.data.delete(key);
      return undefined;
    }
    return entry;
  }

  async get<T>(key: string): Promise<T | undefined> {
    this.checkFault('get', key);
    const entry = this.readEntry(key);
    return entry ? (JSON.parse(entry.value) as T) : undefined;
  }

  async set<T>(key: string, value: T, options?: KvSetOptions): Promise<void> {
    this.checkFault('set', key);
    if (value === undefined) throw new Error('KvStore.set called with undefined');
    const serialized = JSON.stringify(value);
    this.data.set(key, {
      value: serialized,
      ...(options?.ttlSeconds ? { expiresAt: this.clockNow() + options.ttlSeconds * 1000 } : {}),
    });
  }

  async setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    // Everything up to and including the write happens synchronously, so concurrent
    // callers cannot both observe the key as absent.
    this.checkFault('setIfAbsent', key);
    if (this.readEntry(key) !== undefined) return false;
    this.data.set(key, {
      value: JSON.stringify(value),
      ...(options?.ttlSeconds ? { expiresAt: this.clockNow() + options.ttlSeconds * 1000 } : {}),
    });
    return true;
  }

  async delete(key: string): Promise<void> {
    this.checkFault('delete', key);
    this.data.delete(key);
  }

  async list<T>(prefix: string): Promise<Array<KvListEntry<T>>> {
    this.checkFault('list', prefix);
    const entries: Array<KvListEntry<T>> = [];
    for (const key of [...this.data.keys()].sort()) {
      if (!key.startsWith(prefix)) continue;
      const entry = this.readEntry(key);
      if (!entry) continue;
      entries.push({ key, value: JSON.parse(entry.value) as T });
    }
    return entries;
  }

  async setMany(entries: Array<{ key: string; value: unknown }>): Promise<void> {
    this.checkFault('setMany', entries[0]?.key ?? '*');
    // All-or-nothing, like a Forge KVS transaction.
    for (const entry of entries) {
      this.data.set(entry.key, { value: JSON.stringify(entry.value) });
    }
  }

  /** Direct synchronous seeding for tests (bypasses faults and stats). */
  seed<T>(key: string, value: T): void {
    this.data.set(key, { value: JSON.stringify(value) });
  }

  keys(): string[] {
    return [...this.data.keys()].sort();
  }

  /** Raw stored value without expiry filtering. */
  peek<T>(key: string): T | undefined {
    const entry = this.data.get(key);
    return entry ? (JSON.parse(entry.value) as T) : undefined;
  }

  rawSize(): number {
    return this.data.size;
  }

  snapshot(): Array<[string, StoredEntry]> {
    return [...this.data.entries()].map(([key, entry]) => [key, { ...entry }]);
  }
}

/** Deterministic 32-bit PRNG for stress tests (mulberry32). */
export function makeRng(seed: number): { next: () => number; int: (maxExclusive: number) => number; chance: (p: number) => boolean; pick: <T>(list: T[]) => T } {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (maxExclusive: number) => Math.floor(next() * maxExclusive),
    chance: (p: number) => next() < p,
    pick: <T>(list: T[]): T => list[Math.floor(next() * list.length)]!,
  };
}
