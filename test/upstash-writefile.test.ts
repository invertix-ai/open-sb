// upstash().writeFile creates the parent directory only when the path has one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { upstash, type UpstashSdk } from "../src/providers/upstash.ts";

function fake() {
  const mkdirs: string[] = [];
  const writes: string[] = [];
  const box = {
    id: "box-1",
    keepAlive: false,
    async getStatus() { return { status: "idle" }; },
    async getInitCommand() { return ""; },
    files: {
      async mkdir(path: string) { mkdirs.push(path); },
      async write(options: { path: string }) { writes.push(options.path); },
    },
  };
  const sdk = { async get() { return box; } } as unknown as UpstashSdk;
  return { mkdirs, writes, sdk };
}

test("upstash writeFile skips mkdir for slash-less and root-level paths", async () => {
  const { mkdirs, writes, sdk } = fake();
  const provider = upstash({ apiKey: "key", sdk });
  await provider.writeFile("box-1", "notes.txt", "x");
  await provider.writeFile("box-1", "/rootfile", "x");
  assert.deepEqual(mkdirs, []);
  assert.deepEqual(writes, ["notes.txt", "/rootfile"]);
});

test("upstash writeFile creates the parent of a nested path", async () => {
  const { mkdirs, writes, sdk } = fake();
  await upstash({ apiKey: "key", sdk }).writeFile("box-1", "/tmp/dir/a.txt", "x");
  assert.deepEqual(mkdirs, ["/tmp/dir"]);
  assert.deepEqual(writes, ["/tmp/dir/a.txt"]);
});
