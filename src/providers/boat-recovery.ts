// Boat disk checkpoints, admission hints and streamed file transfers for persistent sandboxes.
// These low-level functions accept the caller's SDK client and preserve its errors and cancellation.
import timers from "node:timers/promises";
import { FetchError, ResponseError, type BoatApi, type SandboxActionResponse, type Sandbox, type SshKeyResponse, type FetchAPI } from "@boatdev/sdk";

/** Which of Boat's start windows refused a create, fork or resume (`429 rate_limited`), from its body. Every field
 * is checked: `window` is `minute`, `hour` or `day`; `cause` is `trial`, `plan`, `cap` or `ceiling`;
 * `nextStartAt` is when the window lets the next start through. */
export type StartWindow = { window?: string; cause?: string; limit?: number; nextStartAt?: string };

const word = (value: unknown) => typeof value === "string" && /^[a-z_]{1,16}$/.test(value) ? value : undefined;

export function boatStartWindow(...sources: Record<string, unknown>[]): StartWindow | undefined {
  const field = (name: string) => sources.map(source => source[name]).find(value => value !== undefined);
  const limit = field("limit"), next = field("nextStartAt");
  const window: StartWindow = {
    window: word(field("window")), cause: word(field("cause")),
    limit: typeof limit === "number" && Number.isSafeInteger(limit) && limit >= 0 ? limit : undefined,
    nextStartAt: typeof next === "string" && next.length <= 40 && Number.isFinite(Date.parse(next)) ? new Date(next).toISOString() : undefined,
  };
  return Object.values(window).some(value => value !== undefined) ? window : undefined;
}

/** Match the reset and quota to the same start window, ignoring unrelated IP limits. */
export function boatStartBudget(headers: Headers) {
  const named = /"starts-([a-z]{1,16})";r=(\d{1,9})[^,]*/.exec(headers.get("ratelimit") ?? "");
  if (!named) return undefined;
  const [, window, left] = named;
  const policy = new RegExp(`"starts-${window}";q=(\\d{1,9})`).exec(headers.get("ratelimit-policy") ?? "");
  if (!policy) return undefined;
  const budget = { window, remaining: Number(left), limit: Number(policy[1]) };

  const resetSeconds = Number(/;t=(\d{1,6})/.exec(named[0])?.[1] ?? 60);
  return { ...budget, resetSeconds };
}

export function boatSavedAt(sandbox: Sandbox): Date | undefined {
  const saved = sandbox.snapshotCompletedAt;
  return ["stopped", "archived"].includes(String(sandbox.state)) && sandbox.snapshotAvailable &&
    saved instanceof Date && Number.isFinite(saved.getTime()) ? saved : undefined;
}

/** Omit the body for the ordinary stop. Exact saves require Boat SDK 1.17 or later. */
export function stopBoat(client: BoatApi, sandboxId: string, init: RequestInit, exact = false) {
  return client.stop({ sandboxId, ...(exact ? { stopRequest: { exact: true } } : {}) }, init);
}

export type BoatStopReceipt = { id: string; requestedAt: Date };

/** Call after publishing, under exclusive ownership. A running disk with no pending stop and
 * a subsequent new pending operation establish ordering without comparing clocks across hosts. */
export async function requestBoatSave(boat: Pick<BoatLifecycle, "observe">, sandboxId: string,
  stop: () => Promise<SandboxActionResponse>, signal?: AbortSignal): Promise<BoatStopReceipt | undefined> {
  const before = await boat.observe(sandboxId, signal);
  const prior = before.stop;
  if (before.id !== sandboxId || !READY.has(String(before.state)) ||
      prior?.status === "pending" || prior?.status === "failing") return undefined;
  signal?.throwIfAborted();
  const response = await stop();
  const operation = response.operation ?? response.sandbox?.stop;
  if (!operation?.id || operation.id === prior?.id || operation.status !== "pending" ||
      response.forced || operation.forced || !(operation.requestedAt instanceof Date) ||
      !Number.isFinite(operation.requestedAt.getTime())) return undefined;
  return { id: operation.id, requestedAt: operation.requestedAt };
}

/** Boat's SSH answer: `sshEndpoint` (`host:port`, `[IPv6]:port`) or else `machineIp` on port 22. */
export function boatSshAccess(access: SshKeyResponse) {
  let host = access.machineIp ?? "", port = 22;
  if (access.sshEndpoint) {
    const split = access.sshEndpoint.lastIndexOf(":");
    host = access.sshEndpoint.slice(0, split).replace(/^\[(.*)\]$/, "$1"); // [IPv6]:port
    port = Number(access.sshEndpoint.slice(split + 1));
  }
  return { host, port, user: access.sshUser || "user", hostKey: access.hostKey ?? "" };
}

export type ArchiveStream = { body: ReadableStream<Uint8Array>; length: number };

export async function putBoatFile(b: BoatApi, init: RequestInit, sandboxId: string, path: string,
  data: Uint8Array<ArrayBuffer> | ArchiveStream, send: FetchAPI = fetch) {
  const upload = await b.createUploadUrl({ sandboxId, fileUrlRequest: { path } }, init);
  init.signal?.throwIfAborted();
  if (upload.method !== "PUT") throw new Error("Unexpected file upload method");
  let response: Response;
  try {
    // Only the scoped URL reaches the upload server. Never follow redirects or forward the API bearer.
    response = await send(upload.url, { method: "PUT", redirect: "error", signal: init.signal,
      headers: { "content-type": "application/octet-stream", "content-length": String(data.length) },
      ...(data instanceof Uint8Array ? { body: data } : { body: data.body, duplex: "half" }) });
  } catch (error) { throw new FetchError(error as Error); }
  if (!response.ok) throw new ResponseError(response);
  await response.body?.cancel();
}

/** A partial directory cannot serve as a baseline for reconciling deletions. */
export async function boatSnapshotFolder(b: BoatApi, init: RequestInit, snapshotId: string, path: string) {
  const { raw } = await b.getSnapshotFileRaw({ snapshotId, path }, init);
  if (!raw.body || raw.headers.get("x-snapshot-entry-kind") !== "dir" ||
    Number(raw.headers.get("x-snapshot-skipped-base-image-files")) > 0) {
    await raw.body?.cancel();
    throw new Error("Incomplete workspace snapshot");
  }
  return raw.body;
}

/** Boat's acknowledged deadline; a missing value is never replaced by a local guess. */
export function boatDeadline(sandbox: Sandbox): Date {
  const value = sandbox.archiveAfter;
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new Error("Boat did not acknowledge an auto-stop deadline");
  return value;
}

export interface BoatLifecycle {
  observe(id: string, signal?: AbortSignal): Promise<Sandbox>;
  setTtl(id: string, seconds: number, signal?: AbortSignal): Promise<void>;
}

const READY = new Set(["ready", "idle", "running"]);

/** Guarantee Boat confirms an auto-stop deadline at least `minimumSeconds` away (TTL min(30 d, max(300, min+30))). */
export async function renewBoat(boat: BoatLifecycle, sandboxId: string, minimumSeconds: number, signal?: AbortSignal, observed?: Sandbox): Promise<Sandbox> {
  signal?.throwIfAborted();
  const wanted = Date.now() + minimumSeconds * 1000;
  // Readiness already observed Boat immediately before this call. Reuse that response, never a
  // persisted deadline; a TTL mutation still requires its own fresh provider confirmation below.
  let sandbox = observed ?? await boat.observe(sandboxId, signal);
  if (sandbox.id !== sandboxId) throw new Error("Provider returned another workspace");
  if (!READY.has(String(sandbox.state))) throw new Error("Workspace must be running before lifetime renewal");
  if (boatDeadline(sandbox).getTime() < wanted) {
    await boat.setTtl(sandboxId, Math.min(2_592_000, Math.max(300, minimumSeconds + 30)), signal);
    sandbox = await boat.observe(sandboxId, signal);
  }
  if (sandbox.id !== sandboxId || !READY.has(String(sandbox.state)) || boatDeadline(sandbox).getTime() < wanted)
    throw new Error("Provider did not confirm the requested lifetime");
  return sandbox;
}

/** Poll (never re-send the stop) until Boat reports a completed snapshot, within `timeoutMs`. */
export async function waitForBoatSave(boat: Pick<BoatLifecycle, "observe">, sandboxId: string, timeoutMs: number, signal?: AbortSignal, transient?: (error: unknown) => boolean, receipt?: BoatStopReceipt): Promise<Sandbox | null> {
  signal?.throwIfAborted();
  if (timeoutMs <= 0) return null;
  const until = Date.now() + timeoutMs;
  const deadline = AbortSignal.timeout(timeoutMs);
  const observation = signal ? AbortSignal.any([signal, deadline]) : deadline;
  do {
    try {
      const sandbox = await boat.observe(sandboxId, observation);
      if (sandbox.id === sandboxId) {
        const saved = boatSavedAt(sandbox);
        const stop = sandbox.stop;
        if (receipt && stop?.id === receipt.id && (stop.forced || stop.status === "failed" || stop.status === "superseded"))
          return null;
        // A no-change verification preserves the original snapshot's identity for retention.
        const verified = sandbox.snapshotVerifiedAt ?? saved;
        if (saved && (!receipt || (stop?.id === receipt.id && stop.status === "completed" &&
          verified instanceof Date && verified >= receipt.requestedAt))) return sandbox;
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (deadline.aborted) return null;
      // A bounded GET may fail while the already-requested snapshot still completes.
      const transport = transient?.(error) || (error instanceof DOMException && error.name === "TimeoutError");
      if (!transport) throw error;
    }
    const remaining = until - Date.now();
    if (remaining <= 0) return null;
    await timers.setTimeout(Math.min(1_000, remaining), undefined, { signal });
  } while (Date.now() < until);
  return null;
}
