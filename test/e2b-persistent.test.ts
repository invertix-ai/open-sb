// Timeout, pinned access and retry boundaries that the default public template cannot exercise.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NotFoundError, RateLimitError, type Sandbox } from "e2b";
import { persistentE2B } from "../src/providers/e2b.ts";

function fixture() {
  let paused = true, attempts = 0, ttl = 0;
  const guest = {
    sandboxId: "vm", trafficAccessToken: "private", getHost: (port: number) => port + ".example.org",
    commands: { run: async () => ({ stdout: "password" }) },
    files: { read: async () => "ssh-ed25519 host comment" },
  };
  const SDK = {
    async create(template: string, options: Record<string, unknown>) {
      assert.equal(template, "linux");
      assert.deepEqual(options.lifecycle, { onTimeout: "pause", autoResume: false });
      assert.deepEqual(options.network, { allowPublicTraffic: false });
      assert.equal(options.apiUrl, "https://api.example.org");
      if (++attempts > 1) throw new RateLimitError("private response");
      return guest;
    },
    async setTimeout(_id: string, ms: number) {
      if (paused) throw new NotFoundError("paused");
      ttl = ms;
    },
    async getInfo() { return { sandboxId: "vm", state: paused ? "paused" : "running", endAt: new Date(Date.now() + ttl) }; },
    async connect() { paused = false; return guest; },
  };
  const vm = persistentE2B({ template: "linux", sshPort: 8022, viewer: { port: 6080, command: "start-viewer" },
    Sandbox: SDK as unknown as typeof Sandbox, region: { apiUrl: "https://api.example.org", domain: "example.org" } });
  return { vm, guest };
}

test("a timeout retains the private disk and a paused machine is renewed in place", async () => {
  const { vm } = fixture();
  assert.equal(await vm.create("key"), "vm");
  assert.equal((await vm.observe("vm")).state, "stopped");
  assert.ok((await vm.renew("vm", 60)).expiresAt.getTime() >= Date.now() + 890_000);
  await assert.rejects(vm.create("other"), { code: "rate_limited", status: 429 });
});

test("SSH pins the guest key and neither the viewer nor the tunnel accepts public access", async () => {
  const { vm, guest } = fixture();
  const access = await vm.ssh("vm", "ssh-ed25519 AAAA");
  assert.equal(access.hostKey, "ssh-ed25519 host");
  assert.equal(access.tunnel.url, "wss://8022.example.org");
  const { page, headers } = await vm.desktop("vm");
  assert.equal(headers["e2b-traffic-access-token"], "private");
  assert.equal(page.pathname + page.search, "/vnc.html?path=websockify");
  assert.equal(new URLSearchParams(page.hash.slice(1)).get("password"), "password");
  guest.trafficAccessToken = "";
  await assert.rejects(vm.desktop("vm"), { code: "not_private" });
  await assert.rejects(vm.ssh("vm", "ssh-ed25519 AAAA"), { code: "not_private" });
});
