/**
 * Forge KVS adapter.
 *
 * - Values are JSON objects (Forge storage only).
 * - setIfAbsent uses the atomic FAIL_IF_EXISTS key policy and detects KEY_CONFLICT / HTTP 409.
 * - list follows nextCursor to the end and de-duplicates keys defensively.
 * - setMany writes in chunks of 25 inside KVS transactions (atomic per chunk, 4 MB limit).
 */

import { kvs, WhereConditions, ForgeKvsAPIError } from '@forge/kvs';
import type { KvListEntry, KvSetOptions, KvStore } from '../core/store';

function toTtlOptions(options?: KvSetOptions): { ttl?: { value: number; unit: 'SECONDS' } } {
  if (!options?.ttlSeconds || !Number.isFinite(options.ttlSeconds) || options.ttlSeconds <= 0) return {};
  return { ttl: { value: Math.max(1, Math.ceil(options.ttlSeconds)), unit: 'SECONDS' as const } };
}

export function isKeyConflict(error: unknown): boolean {
  if (error instanceof ForgeKvsAPIError) {
    return error.code === 'KEY_CONFLICT' || error.responseDetails?.status === 409;
  }
  const candidate = error as { code?: unknown; responseDetails?: { status?: unknown }; message?: unknown } | null;
  if (!candidate) return false;
  return (
    candidate.code === 'KEY_CONFLICT' ||
    candidate.responseDetails?.status === 409 ||
    /KEY_CONFLICT|already exists|409/.test(String(candidate.message ?? ''))
  );
}

export class ForgeKvStore implements KvStore {
  async get<T>(key: string): Promise<T | undefined> {
    const value = await kvs.get<T>(key);
    return value ?? undefined;
  }

  async set<T>(key: string, value: T, options?: KvSetOptions): Promise<void> {
    const ttl = toTtlOptions(options);
    if (ttl.ttl) await kvs.set(key, value, { ttl: ttl.ttl });
    else await kvs.set(key, value);
  }

  async setIfAbsent<T>(key: string, value: T, options?: KvSetOptions): Promise<boolean> {
    try {
      await kvs.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS', ...toTtlOptions(options) });
      return true;
    } catch (error) {
      if (isKeyConflict(error)) return false;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await kvs.delete(key);
  }

  async list<T>(prefix: string): Promise<Array<KvListEntry<T>>> {
    const byKey = new Map<string, KvListEntry<T>>();
    let cursor: string | undefined;
    let pages = 0;

    do {
      let query = kvs
        .query()
        .where('key', WhereConditions.beginsWith(prefix))
        .limit(100);
      if (cursor) query = query.cursor(cursor);
      const page = await query.getMany<T>();
      for (const item of page.results ?? []) {
        // Defensive: never let a backend quirk leak a key from outside the requested prefix.
        if (typeof item.key === 'string' && item.key.startsWith(prefix)) {
          byKey.set(item.key, { key: item.key, value: item.value });
        }
      }
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 10_000);

    return [...byKey.values()];
  }

  async setMany(entries: Array<{ key: string; value: unknown }>): Promise<void> {
    const CHUNK = 25; // KVS transaction limit
    for (let start = 0; start < entries.length; start += CHUNK) {
      const chunk = entries.slice(start, start + CHUNK);
      if (chunk.length === 0) continue;
      const tx = kvs.transact();
      for (const entry of chunk) tx.set(entry.key, entry.value);
      await tx.execute();
    }
  }
}
