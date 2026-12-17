// Private persistent E2B templates. The guest supplies sshd, a WebSocket bridge and a noVNC launcher.
// Unlike short-lived sandboxes, a timeout always pauses the machine and renewal verifies the deadline.
import { CommandExitError, NotFoundError, RateLimitError, Sandbox, SandboxError, SandboxNotRunningError, SandboxUnreachableError, ServiceBusyError, TimeoutError, type SandboxInfo } from "e2b";
import { setTimeout as sleep } from "node:timers/promises";
import { SandboxError as Failure } from "../errors.ts";
import type { E2BOptions } from "./e2b.ts";

export interface PersistentE2BOptions extends Pick<E2BOptions, "apiKey" | "region" | "Sandbox" | "ttlSeconds"> {
  template: string;
  sshPort: number;
  /** Trusted guest command returning the eight-character password of the private viewer. */
  viewer: { command: string; port: number };
  /** Translate bounded errors into the application's own types. */
  mapError?(error: Failure): Error;
  /** Handle a failed guest command locally. Do not log its output. */
  commandError?(exitCode: number, stderr: string): Error;
}

/** E2B's longest timeout; it replaces the timeout rather than extending it. */
const MAX_TTL_SECONDS = 86_400;
const COMMAND_MS = 600_000;
const HOST_KEY = "/etc/ssh/ssh_host_ed25519_key.pub";
/** How long a renewal waits for a pause in progress. */
const PAUSING_MS = 15_000;

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

function observation(info: SandboxInfo) {
  const paused = info.state === "paused";
  const end = info.endAt instanceof Date && !Number.isNaN(info.endAt.getTime()) ? info.endAt : null;
  const state: "stopped" | "running" | "starting" = paused ? "stopped" : info.state === "running" ? "running" : "starting";
  return { id: info.sandboxId, state, expiresAt: paused ? null : end, savedAt: paused ? end ?? new Date() : null,
    telemetry: { state: info.state } };
}

/** For private Linux images with a desktop account named user. Each call opens a fresh connection so
 * another worker may pause or resume the sandbox between calls. Never send access headers to a browser. */
export function persistentE2B(config: PersistentE2BOptions) {
  const SDK = config.Sandbox ?? Sandbox;
  const ttlSeconds = config.ttlSeconds ?? 900;
  const options = (signal?: AbortSignal) => ({ apiKey: config.apiKey, ...config.region, ...(signal ? { signal } : {}) });
  const failure = (code: string, status?: number, kind: Failure["kind"] = "rejected") => {
    const error = new Failure(kind, "e2b", { code, status });
    return config.mapError?.(error) ?? error;
  };
  // A guest command timeout is not evidence that the control plane is down.
  const outage = (error: unknown): never => {
    const status = error instanceof SandboxError ? error.statusCode : error instanceof ServiceBusyError ? 503 : undefined;
    const network = error instanceof TypeError && error.message === "fetch failed";
    const timeout = error instanceof TimeoutError && !(error instanceof SandboxNotRunningError);
    if ((status !== undefined && status >= 500) || network || timeout)
      throw failure(status !== undefined ? "unavailable" : timeout ? "timeout" : "network", status, "unavailable");
    if (error instanceof SandboxError) throw failure("sdk_error", status);
    throw error;
  };
  const lost = (error: unknown): never => { throw error instanceof NotFoundError ? failure("lost", 404, "not_found") : outage(error); };
  const info = (id: string, signal?: AbortSignal) => SDK.getInfo(id, options(signal)).catch(lost);
  // Only retry a connection after confirming a pause, never repeat a guest command.
  const open = (id: string, signal?: AbortSignal) => SDK.connect(id, options(signal)).catch(async error => {
    if (!(error instanceof SandboxNotRunningError)) return lost(error);
    const state = (await info(id, signal)).state;
    if (state === "paused") return SDK.connect(id, options(signal)).catch(lost);
    throw state === "running" ? failure("not_running") : failure("lost", 404, "not_found");
  });
  // A call to a connected sandbox that cannot reach it (unreachable, 5xx, network) is an outage too; a command's
  // own failure or timeout is not.
  const reach = (error: unknown): never => {
    const status = error instanceof SandboxError && !(error instanceof CommandExitError) ? error.statusCode : undefined;
    const network = error instanceof TypeError && error.message === "fetch failed";
    if (error instanceof SandboxUnreachableError || (status !== undefined && status >= 500) || network)
      throw failure(status !== undefined ? "unavailable" : "network", status, "unavailable");
    if (error instanceof SandboxError) throw failure("sdk_error", status);
    throw error;
  };
  const on = async <T>(id: string, signal: AbortSignal | undefined, work: (sandbox: Sandbox) => Promise<T>): Promise<T> =>
    work(await open(id, signal)).catch(reach);
  return {
    name: "e2b",
    observe: async (id: string, signal?: AbortSignal) => observation(await info(id, signal)),
    async create(key: string, signal?: AbortSignal, labels?: Record<string, string>) {
      if (!/^[a-z0-9-]{1,255}$/.test(key)) throw failure("invalid_idempotency_key", 400);
      const sandbox = await SDK.create(config.template, { ...options(signal),
        idempotencyKey: key, metadata: labels,
        timeoutMs: ttlSeconds * 1000, lifecycle: { onTimeout: "pause", autoResume: false },
        network: { allowPublicTraffic: false } }).catch((error: unknown) => {
        if (error instanceof RateLimitError) throw failure("rate_limited", 429, "unavailable");
        return outage(error);
      });
      return sandbox.sandboxId;
    },
    async resume(id: string, signal?: AbortSignal) { await open(id, signal); },
    async stop(id: string, signal?: AbortSignal) {
      try { await SDK.pause(id, options(signal)); }
      catch (error) { lost(error); }
    },
    async waitStopped(id: string, timeoutMs: number, signal?: AbortSignal) {
      for (const until = Date.now() + timeoutMs; ;) {
        const observed = observation(await info(id, signal));
        if (observed.state === "stopped") return observed;
        if (Date.now() >= until) return null;
        await sleep(1_000, undefined, { signal });
      }
    },
    async renew(id: string, minimumSeconds: number, signal?: AbortSignal) {
      // The 30 s margin covers the calls and clock skew; E2B allows no more than 24 hours in all.
      if (minimumSeconds + 30 > MAX_TTL_SECONDS) throw failure("ttl_too_long", 409);
      const wanted = Date.now() + minimumSeconds * 1000;
      // Never shorter than a new computer's lifetime: setting a timeout replaces the current one.
      const timeout = () => SDK.setTimeout(id, Math.max(ttlSeconds, minimumSeconds + 30) * 1000, options(signal));
      try { await timeout(); }
      catch (error) {
        // E2B answers not found for a sandbox that paused (or is pausing) on its own timeout: wait for the pause,
        // resume it and set the timeout again, rather than call a retained computer lost.
        if (!(error instanceof NotFoundError)) outage(error);
        let state = (await info(id, signal)).state;
        for (const until = Date.now() + PAUSING_MS; state !== "running" && state !== "paused";) {
          if (Date.now() >= until) throw failure("pausing", 409);
          await sleep(1_000, undefined, { signal });
          state = (await info(id, signal)).state;
        }
        if (state === "paused") await open(id, signal);
        await timeout().catch(lost);
      }
      const renewed = observation(await info(id, signal));
      // Only a deadline the provider confirms past what was asked (a concurrent
      // shorter timeout could have replaced this one).
      if (renewed.state !== "running" || !renewed.expiresAt || renewed.expiresAt.getTime() < wanted)
        throw failure("lifetime_unconfirmed", 409);
      return { ...renewed, expiresAt: renewed.expiresAt };
    },
    command: (id: string, command: string, signal?: AbortSignal) => on(id, signal, async sandbox => {
      // The desktop user's shell; callers add sudo.
      try { return (await sandbox.commands.run(command, { user: "user", timeoutMs: COMMAND_MS, ...(signal ? { signal } : {}) })).stdout; }
      catch (error) {
        if (error instanceof CommandExitError)
          throw config.commandError?.(error.exitCode, error.stderr) ?? failure("command_failed");
        throw error;
      }
    }),
    writeFile: (id: string, path: string, data: Uint8Array, signal?: AbortSignal) => on(id, signal, async sandbox => {
      await sandbox.files.write(path, new Blob([new Uint8Array(data)]), { user: "user", ...(signal ? { signal } : {}) });
    }),
    writeArchive: (id: string, path: string, body: ReadableStream<Uint8Array>, signal: AbortSignal) => on(id, signal, async sandbox => {
      await sandbox.files.write(path, body, { user: "user", signal, useOctetStream: true });
    }),
    readArchive: (id: string, path: string, signal: AbortSignal) => on(id, signal, async sandbox => {
      const options = { user: "user", signal };
      const length = Number((await sandbox.commands.run(`stat -c %s -- ${quote(path)}`, options)).stdout.trim());
      if (!Number.isSafeInteger(length) || length <= 0) throw new Error("Invalid return archive size");
      return { length, body: await sandbox.files.read(path, { ...options, format: "stream" }) };
    }),
    downloadFile: (id: string, path: string, maxBytes: number, signal?: AbortSignal) => on(id, signal, async sandbox => {
      const size = Number((await sandbox.commands.run(`stat -c %s -- ${quote(path)}`, { user: "user", ...(signal ? { signal } : {}) })).stdout.trim());
      if (!Number.isSafeInteger(size) || size > maxBytes) throw failure("file_too_large", 413);
      const bytes = Buffer.from(await sandbox.files.read(path, { format: "bytes", user: "user", ...(signal ? { signal } : {}) }));
      if (bytes.length > maxBytes) throw failure("file_too_large", 413);
      return bytes;
    }),
    async ssh(id: string, publicKey: string, signal?: AbortSignal) {
      if (!/^ssh-ed25519 [A-Za-z0-9+/=]+$/.test(publicKey.trim())) throw failure("unsupported_ssh_key", 400);
      return on(id, signal, async sandbox => {
        if (!sandbox.trafficAccessToken) throw failure("not_private", 502);
        const key = publicKey.trim();
        await sandbox.commands.run(`touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && ` +
          `(grep -qxF ${quote(key)} ~/.ssh/authorized_keys || printf '%s\\n' ${quote(key)} >> ~/.ssh/authorized_keys)`,
        { user: "user", ...(signal ? { signal } : {}) });
        const hostKey = (await sandbox.files.read(HOST_KEY, { ...(signal ? { signal } : {}) })).trim().split(/\s+/).slice(0, 2).join(" ");
        if (!/^ssh-ed25519 [A-Za-z0-9+/=]+$/.test(hostKey)) throw failure("invalid_host_key", 502);
        return { user: "user", hostKey, tunnel: { url: `wss://${sandbox.getHost(config.sshPort)}`,
          headers: { "e2b-traffic-access-token": sandbox.trafficAccessToken } } };
      });
    },
    desktop: (id: string, signal?: AbortSignal) => on(id, signal, async sandbox => {
      if (!sandbox.trafficAccessToken) throw failure("not_private", 502);
      const password = (await sandbox.commands.run(config.viewer.command,
        { user: "user", timeoutMs: 60_000, ...(signal ? { signal } : {}) })).stdout.trim().split("\n").at(-1) ?? "";
      if (!/^[A-Za-z0-9]{8}$/.test(password)) throw failure("viewer_not_ready", 503);
      const page = new URL(`https://${sandbox.getHost(config.viewer.port)}/vnc.html`);
      page.searchParams.set("path", "websockify");
      // noVNC reads its fragment locally. Keep credentials out of HTTP request targets.
      page.hash = new URLSearchParams({ password }).toString();
      return { page, headers: { "e2b-traffic-access-token": sandbox.trafficAccessToken } };
    }),
    async discard(id: string, signal?: AbortSignal) { await SDK.kill(id, options(signal)).catch(outage); },
  };
}
