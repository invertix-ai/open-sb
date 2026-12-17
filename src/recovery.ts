// Coordinate recovery without sharing guest data. The application owns the durable lease, scheduling,
// identity checks on its workspace and the final transaction that switches machines.
import { setTimeout as delay } from "node:timers/promises";

export interface ProbeStore {
  /** Return a new generation if this worker owns the probe, otherwise null. */
  reserve(scope: string, join: boolean): Promise<number | null>;
  /** Only report a result published for the latest reservation. */
  read(scope: string): Promise<boolean | null>;
  /** Compare the generation atomically. False means a newer probe owns the result. */
  publish(scope: string, generation: number, up: boolean): Promise<boolean>;
}

type Probe = (signal: AbortSignal) => Promise<boolean>;

/** Coalesce probes locally and across workers. Only false is evidence to switch providers.
 * Keep account/region and operation (e.g. snapshot reads versus starts) separate in the scope.
 * Probes must honour the signal. The store's lease must outlast the timeout. */
export function recoveryProbes(store: ProbeStore, timeoutMs = 5_000) {
  const checks = new Map<string, Promise<boolean | null>>();
  async function probe(scope: string, check: Probe, join = false): Promise<boolean | null> {
    const generation = await store.reserve(scope, join);
    if (generation === null) {
      const until = Date.now() + timeoutMs;
      for (;;) {
        const result = await store.read(scope);
        if (result !== null || !join || Date.now() >= until) return result;
        await delay(100);
      }
    }
    const signal = AbortSignal.timeout(timeoutMs);
    const up = await check(signal).catch(error => {
      if (signal.aborted) return false;
      throw error;
    });
    return await store.publish(scope, generation, up) ? up : null;
  }

  function shared(scope: string, check: Probe) {
    let result = checks.get(scope);
    if (!result) {
      result = probe(scope, check, true).catch(() => null).finally(() => checks.delete(scope));
      checks.set(scope, result);
    }
    return result;
  }
  return { probe, shared };
}

export interface SavedSnapshot {
  id: string;
  sandboxId: string;
  status: string;
  completedAt?: Date | null;
  createdAt?: Date | null;
}

/** Seed only from the requested machine. A missing folder can be retried under an older name.
 * The caller supplies trusted folder names and maps missing folders to null. */
export async function seedFromSnapshot(source: string, snapshot: SavedSnapshot | null | undefined,
  folders: readonly string[], read: (id: string, folder: string) => Promise<ReadableStream<Uint8Array> | null>,
  write: (body: ReadableStream<Uint8Array>) => Promise<void>) {
  if (!snapshot || snapshot.sandboxId !== source || snapshot.status !== "completed" || !snapshot.id) return null;
  for (const folder of folders) {
    const body = await read(snapshot.id, folder);
    if (!body) continue;
    try {
      await write(body);
      return { folder, id: snapshot.id, at: snapshot.completedAt?.getTime() ?? snapshot.createdAt?.getTime() ?? null };
    } finally {
      await body.cancel().catch(() => undefined);
    }
  }
  return null;
}

type Archive = { body: ReadableStream<Uint8Array>; length: number };

/** End both sides on cancellation or upload failure, even if signing failed before the first read. */
export async function transferArchive(read: (signal: AbortSignal) => Promise<Archive>,
  write: (archive: Archive, signal: AbortSignal) => Promise<void>, signal: AbortSignal) {
  const controller = new AbortController();
  const transfer = AbortSignal.any([signal, controller.signal]);
  transfer.throwIfAborted();
  const archive = await read(transfer);
  try {
    await write(archive, transfer);
    return archive.length;
  } finally {
    controller.abort();
    await archive.body.cancel().catch(() => undefined);
  }
}

/** Freeze the source only after the destination is ready. On any failure, including a lost save
 * acknowledgement, reopen the source using an independent cleanup deadline. On success leave it
 * frozen until the caller has durably switched ownership. Never delete a machine here. */
export async function checkpointHandoff(options: {
  freeze(): Promise<void>;
  transfer(): Promise<number>;
  publish(): Promise<void>;
  save(): Promise<{ savedAt: Date | null } | null>;
  unfreeze(signal: AbortSignal): Promise<void>;
}) {
  try {
    await options.freeze();
    const bytes = await options.transfer();
    await options.publish();
    const saved = await options.save();
    if (!saved?.savedAt || !Number.isFinite(saved.savedAt.getTime())) throw new Error("Unconfirmed destination save");
    return { bytes, savedAt: saved.savedAt };
  } catch (error) {
    await options.unfreeze(AbortSignal.timeout(30_000)).catch(() => undefined);
    throw error;
  }
}
