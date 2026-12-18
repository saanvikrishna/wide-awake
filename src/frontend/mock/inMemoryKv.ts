/** In-memory KvStore used by the local mock. Values are stored as JSON clones, like Forge KVS. */

import type { KvListEntry, KvSetOptions, KvStore } from '@core/store';

function clone<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(JSON.stringify(value)) as T;
}

export interface InMemoryKvEntry {
  value: string;
  expiresAt?: number;
}

export class InMemoryKvStore implements KvStore {
  private data = new Map<string, InMemoryKvEntry>();

  /** Serialisable entries for demo persistence across page reloads. */
  dump(): Array<[string, InMemoryKvEntry]> {
    return [...this.data.entries()].map(([key, entry]) => [key, { ...entry }]);
  }

  restore(entries: Array<[string, InMemoryKvEntry]>): void {
    if (!Array.isArray(entries)) return;
    this.data = new Map(
      entries
        .filter((entry) => Array.isArray(entry) && typeof entry[0] === 'string' && entry[1] && typeof entry[1].value === 'string')
        .map(([key, entry]) => [key, { ...entry }]),
    );
  }

  async get<T>(key: string): Promise<T | undefined> {
    const entry = this.data.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
      this.data.delete(key);
      return undefined;
    }
    return JSON.parse(entry.value) as T;
  }

  async set<T>(key: string, value: T, options?: KvSetOptions): Promise<void> {
    this.data.set(key, {
      value: JSON.stringify(value),
      ...(options?.ttlSeconds ? { expiresAt: Date.now() + options.ttlSeconds * 1000 } : {}),
    });
  }

  async setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    if (await this.get(key) !== undefined) return false;
    await this.set(key, value, options);
    return true;
  }

  async delete(key: string): Promise<void> {
    this.data.delete(key);
  }

  async list<T>(prefix: string): Promise<Array<KvListEntry<T>>> {
    const now = Date.now();
    const results: Array<KvListEntry<T>> = [];
    for (const [key, entry] of this.data.entries()) {
      if (!key.startsWith(prefix)) continue;
      if (entry.expiresAt !== undefined && entry.expiresAt <= now) {
        this.data.delete(key);
        continue;
      }
      results.push({ key, value: JSON.parse(entry.value) as T });
    }
    return results.sort((a, b) => a.key.localeCompare(b.key));
  }

  async setMany(entries: Array<{ key: string; value: unknown }>): Promise<void> {
    for (const entry of entries) await this.set(entry.key, entry.value);
  }
}
