// Boat provider details that the live conformance suite cannot pin down; a fake SDK client, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ResponseError, type BoatApi } from "@boatdev/sdk";
import { boat, boatStartBudget, boatSnapshotFolder, waitForBoatSave } from "../src/providers/boat.ts";

test("portUrl falls back from the localhost relay and swaps the URL token for its cookie", async () => {
  const asked: boolean[] = [];
  const client = {
    async hostPort({ hostPortRequest }: { hostPortRequest: { localhost: boolean } }) {
      asked.push(hostPortRequest.localhost);
      if (hostPortRequest.localhost)
        throw new ResponseError(Response.json({ code: "localhost_relay_failed" }, { status: 500 }));
      return { url: "https://box-9333.on.boat.dev/?_token=tok", isProtected: true, access: "private" };
    },
  } as unknown as BoatApi;
  const seen: string[] = [];
  const fetch = (async (url: URL | string) => {
    seen.push(String(url));
    return new Response(null, { status: 302, headers: [["location", "/"], ["set-cookie", "_port_auth=c1; Path=/; HttpOnly; Secure"]] });
  }) as typeof globalThis.fetch;
  const provider = boat({ client, fetch });
  assert.deepEqual(await provider.portUrl("bx_1", 9333), { url: "https://box-9333.on.boat.dev/", headers: { cookie: "_port_auth=c1" } });
  assert.deepEqual(asked, [true, false]);
  assert.deepEqual(seen, ["https://box-9333.on.boat.dev/?_token=tok"]);
});

test("exact stop is opt-in and a previous save is not proof that the current stop finished", async () => {
  const requests: unknown[] = [];
  const saved = new Date();
  let state = "archiving";
  const client = {
    async stop(request: unknown) { requests.push(request); },
    async get() { return { sandbox: { id: "vm", state, snapshotAvailable: true, snapshotCompletedAt: saved } }; },
  } as unknown as BoatApi;
  await boat({ client }).pause("vm");
  const provider = boat({ client, exactStop: true });
  await provider.pause("vm");
  assert.deepEqual(requests, [{ sandboxId: "vm" }, { sandboxId: "vm", stopRequest: { exact: true } }]);
  assert.equal((await provider.get("vm"))?.savedAt, undefined);
  state = "archived";
  const observe = async () => (await client.get({ sandboxId: "vm" })).sandbox;
  assert.equal((await waitForBoatSave({ observe }, "vm", 1000))?.snapshotCompletedAt, saved);
  assert.equal((await provider.get("vm"))?.savedAt, saved);
});

test("a start budget never uses a neighbouring IP reset", () => {
  assert.deepEqual(boatStartBudget(new Headers({
    ratelimit: '"ip";r=2;t=1, "starts-hour";r=3;t=750',
    "ratelimit-policy": '"starts-hour";q=500;w=3600',
  })), { window: "hour", remaining: 3, limit: 500, resetSeconds: 750 });
});

test("partial snapshot streams are released instead of being used as deletion baselines", async () => {
  const raw = new Response("partial", { headers: {
    "x-snapshot-entry-kind": "dir", "x-snapshot-skipped-base-image-files": "1",
  } });
  const client = { getSnapshotFileRaw: async () => ({ raw }) } as unknown as BoatApi;
  await assert.rejects(boatSnapshotFolder(client, {}, "snapshot", "/data"), /Incomplete/);
  assert.ok(raw.bodyUsed);
});
