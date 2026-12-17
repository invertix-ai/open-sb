// Concurrency, cancellation and ownership failures do not require provider credentials.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkpointHandoff, recoveryProbes, seedFromSnapshot, transferArchive } from "../src/index.ts";

test("followers share only a scoped result and a superseded outage cannot start a switch", async () => {
  let calls = 0;
  const probes = recoveryProbes({
    reserve: async () => 1, read: async () => null, publish: async scope => scope !== "stale",
  });
  const down = async () => { calls++; return false; };
  const shared = () => probes.shared("start", down);
  assert.deepEqual(await Promise.all([shared(), shared(), probes.shared("snapshot", async () => true)]), [false, false, true]);
  assert.equal(calls, 1);
  assert.equal(await probes.probe("stale", down), null);
  assert.equal(await probes.shared("start", async () => { throw new Error("unauthorized"); }), null);
});

test("never read another machine's snapshot, even if it is complete", async () => {
  const snapshot = { sandboxId: "other", id: "s", status: "completed" };
  assert.equal(await seedFromSnapshot("vm", snapshot, ["folder"], async () => assert.fail(), async () => assert.fail()), null);
});

test("a failed upload releases the source before the first read", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  await assert.rejects(transferArchive(async () => ({ body, length: 1 }), async () => { throw new Error("sign"); },
    AbortSignal.timeout(1000)), /sign/);
  assert.ok(cancelled);
});

test("a lost save receipt reopens the source, only a confirmed save may leave it frozen", async () => {
  const calls: string[] = [];
  const handoff = (savedAt: Date | null) => checkpointHandoff({
    async freeze() { calls.push("freeze"); }, async transfer() { calls.push("transfer"); return 1; },
    async publish() { calls.push("publish"); }, async save() { calls.push("save"); return { savedAt }; },
    async unfreeze(signal) { signal.throwIfAborted(); calls.push("thaw"); },
  });
  await assert.rejects(handoff(null), /Unconfirmed/);
  assert.deepEqual(calls.splice(0), ["freeze", "transfer", "publish", "save", "thaw"]);
  const savedAt = new Date();
  assert.deepEqual(await handoff(savedAt), { bytes: 1, savedAt });
  assert.deepEqual(calls, ["freeze", "transfer", "publish", "save"]);
});
