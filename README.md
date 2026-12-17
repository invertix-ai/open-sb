<p align="center">
  <img src="assets/providers.svg" alt="open-sb: one interface over 17 sandbox providers, with the capabilities each one supports" width="100%">
</p>

<h1 align="center">open-sb</h1>

<p align="center">
  <b>One TypeScript interface for agent sandboxes.</b><br>
  Pick your providers in a config file, say which features you need, and know before production whether they all have them.
</p>

<p align="center">
  <a href="https://github.com/invertix-ai/open-sb/actions/workflows/ci.yml"><img src="https://github.com/invertix-ai/open-sb/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A522.18-339933.svg" alt="Node 22.18 or later">
</p>

---

AI agents need somewhere to run code: a VM or container they can start, run commands in, pause, and come back to.
Every provider has its own API, its own words for the same things, and its own gaps. Switching providers, or
keeping a second one ready for when the first is down, means rewriting the glue each time.

open-sb is that glue, written once. Think of it as OpenTofu for agent sandboxes: a config file lists the
providers, and every provider speaks the same interface. It ships with **17 providers**: E2B, Daytona, Vercel
Sandbox, Modal, Fly Sprites, Fly Machines, Runloop, CodeSandbox, Morph Cloud, Blaxel, Upstash Box, Freestyle,
HOPX, Beam, Boat, Agent37 and Docker. Every integration makes the next switch cheaper.

- **One interface.** `create`, `exec`, `readFile`, `writeFile` and friends work the same on every provider.
- **Capabilities you can check.** Pause, snapshots, SSH, port URLs and more are declared per provider, and a
  missing one is caught at three points: when you type-check, when your app starts, and in CI.
- **Failover built in.** List providers in order. When the first has an outage, work moves to the next.
- **Honest providers.** A shared conformance suite runs against real sandboxes, so a provider cannot claim a
  capability it does not have.

## Quick start

```ts
// sandbox.config.ts
import { defineConfig } from "@invertix/open-sb";
import { e2b } from "@invertix/open-sb/e2b";
import { daytona } from "@invertix/open-sb/daytona";

export default defineConfig({
  // What your application needs from every provider.
  requires: ["pause", "persistentDisk", "background"],
  // Tried in order: Daytona takes over when E2B is down.
  providers: [
    e2b({ apiKey: process.env.E2B_API_KEY }),
    daytona({ apiKey: process.env.DAYTONA_API_KEY }),
  ],
});
```

```ts
import { assertCompatible, failover } from "@invertix/open-sb";
import config from "./sandbox.config.ts";

assertCompatible(config); // throws at startup if a provider lacks a required capability

const { provider, result: sandbox } = await failover(
  config,
  provider => provider.create({ labels: { agent: "a1" } }),
  { onFallback: ({ from, to }) => console.warn(`${from} is down, using ${to}`) },
);

const { stdout } = await provider.exec(sandbox.id, "echo hello");
await provider.writeFile(sandbox.id, "/home/user/notes.txt", "remember this");
await provider.pause(sandbox.id); // typed: every provider in this config has `pause`
```

Add Modal (no `pause`) to that config and `tsc` fails before anything runs.

## Three checks, one source of truth

| When | How | Catches |
| --- | --- | --- |
| Type-check | `defineConfig` and `defineProvider` | A provider missing a required capability, or declaring one without its methods |
| Startup | `assertCompatible(config)` | The same, for JavaScript and providers loaded at runtime |
| CI | `conformance(provider)` | A provider whose capability does not actually work against the real service |

From the command line:

```sh
pnpm exec open-sb check
```

```
capability       e2b  daytona
pause*           yes  yes
snapshot         yes  yes
ttl              yes  -
ports            yes  yes
ssh              -    -
desktop          yes  yes
background*      yes  yes
persistentDisk*  yes  yes
(* required)
```

It exits with code 1 and names the gap when a provider is missing a required capability, so it can gate CI.

## The interface

Every provider implements the core:

| Method | Does |
| --- | --- |
| `create({ image?, labels?, idempotencyKey? })` | Starts a sandbox |
| `get(id)` / `list({ labels })` | Finds sandboxes, by ID or by labels |
| `destroy(id)` | Deletes it; deleting twice is fine |
| `exec(id, command, { cwd?, env?, timeoutMs? })` | Runs a shell command, returns exit code, stdout and stderr |
| `readFile(id, path)` / `writeFile(id, path, data)` | Moves text or binary files in and out |

Optional capabilities:

| Capability | Methods | Meaning |
| --- | --- | --- |
| `pause` | `pause`, `resume` | Sleep and wake; the sandbox keeps its identity |
| `persistentDisk` | | Files survive pause and resume (requires `pause`) |
| `snapshot` | `snapshot`, `listSnapshots`, `deleteSnapshot` | Save a sandbox as a named image; `create({ image })` starts from it |
| `ttl` | `setTtl` | The provider ends the sandbox on its own (stops or deletes it, per provider); `get()` reports `expiresAt` |
| `ports` | `portUrl` | A private HTTPS address for a port inside the sandbox |
| `ssh` | `ssh` | An SSH endpoint and host key for a public key you supply |
| `desktop` | `desktop` | A viewer URL, optionally a live RFB WebSocket with its password, expiry or required headers, for a graphical desktop |
| `background` | `startBackground` | A process that keeps running after the call returns |

Every failure is a `SandboxError` with a `kind`: `unavailable` (an outage, so failover moves on), `not_found`,
`rejected` or `timeout`. Provider error bodies never leak into messages.

## Providers

| Provider | Import | Install | Capabilities | Live conformance |
| --- | --- | --- | --- | --- |
| [E2B](https://e2b.dev) | `@invertix/open-sb/e2b` | `e2b` | pause, persistentDisk, snapshot, ttl, ports, desktop, background | passes |
| [Daytona](https://daytona.io) | `@invertix/open-sb/daytona` | `@daytonaio/sdk` | pause, persistentDisk, snapshot, ttl, ports, desktop, background | desktop verified; full suite pending |
| [Vercel Sandbox](https://vercel.com/docs/vercel-sandbox) | `@invertix/open-sb/vercel` | `@vercel/sandbox` | pause, persistentDisk, ttl, ports, background | not run yet |
| [Modal](https://modal.com) | `@invertix/open-sb/modal` | `modal` | snapshot, ports, background | not run yet |
| [Fly Sprites](https://sprites.dev) | `@invertix/open-sb/sprites` | `@fly/sprites` (Node 24+) | background | not run yet |
| [Fly Machines](https://fly.io/docs/machines/) | `@invertix/open-sb/fly` | nothing (REST API) | pause, persistentDisk, background | not run yet |
| [Runloop](https://runloop.ai) | `@invertix/open-sb/runloop` | `@runloop/api-client` | pause, persistentDisk, snapshot, ports, background | not run yet |
| [CodeSandbox](https://codesandbox.io/sdk) | `@invertix/open-sb/codesandbox` | `@codesandbox/sdk` | pause, persistentDisk, snapshot, ports, background | not run yet |
| [Morph Cloud](https://cloud.morph.so) | `@invertix/open-sb/morph` | `morphcloud` | pause, persistentDisk, snapshot, ttl, ports, background | not run yet |
| [Blaxel](https://blaxel.ai) | `@invertix/open-sb/blaxel` | `@blaxel/core` | pause, persistentDisk, snapshot, ttl, ports, background | not run yet |
| [Upstash Box](https://upstash.com) | `@invertix/open-sb/upstash` | `@upstash/box` | pause, persistentDisk, ports, background | not run yet |
| [Freestyle](https://freestyle.sh) | `@invertix/open-sb/freestyle` | `freestyle` | pause, persistentDisk, snapshot, ttl, ports, background | not run yet |
| [HOPX](https://hopx.ai) | `@invertix/open-sb/hopx` | `@hopx-ai/sdk` | pause, persistentDisk, ttl, ports, background | not run yet |
| [Beam](https://beam.cloud) | `@invertix/open-sb/beam` | `@beamcloud/beam-js` | pause, persistentDisk, snapshot, ttl, ports, background | not run yet |
| [Boat](https://boat.dev) | `@invertix/open-sb/boat` | `@boatdev/sdk` | all eight | 7 of 11 pass |
| [Agent37](https://agent37.com) | `@invertix/open-sb/agent37` | nothing | pause, persistentDisk, ports, background | passes |
| [Docker](https://www.docker.com) | `@invertix/open-sb/docker` | nothing; needs Docker running | pause, persistentDisk, snapshot, background | passes, every CI run |

Logos are trademarks of their owners and are shown only to identify each provider.

Each provider's SDK is an optional peer dependency: install only the ones you use. Docker is handy for local
development and tests: no account, no cost, same interface.

Capabilities are only declared when the provider can honour them exactly; why one is missing is written at the
top of each provider file. A few examples:

- Modal fixes a sandbox's lifetime at creation and cannot extend it, so it has no `ttl`.
- Fly Machines lose their root filesystem on stop, so `pause` uses suspend, which keeps it.
- Fly Sprites suspend themselves when idle and have no pause call, so they offer only the core and `background`.
- Where a provider has no labels or idempotency key, open-sb stores them in names, tags or metadata, and
  `list({ labels })` always filters exactly.

### Add your own

A provider is a function that returns `defineProvider(...)`. List the capabilities it has, and the type checker
insists on their methods:

```ts
import { defineProvider } from "@invertix/open-sb";

export function myCloud(options: { apiKey: string }) {
  return defineProvider({
    name: "my-cloud",
    capabilities: ["pause"] as const,
    async create(opts) { /* ... */ },
    async get(id) { /* ... */ },
    async list(filter) { /* ... */ },
    async destroy(id) { /* ... */ },
    async exec(id, command, opts) { /* ... */ },
    async readFile(id, path) { /* ... */ },
    async writeFile(id, path, data) { /* ... */ },
    async pause(id) { /* ... */ },   // required because of "pause"
    async resume(id) { /* ... */ },
  });
}
```

Then prove it works against the real service:

```ts
// my-cloud.conformance.ts, run with `node --test`
import { conformance } from "@invertix/open-sb/conformance";
import { myCloud } from "./my-cloud.ts";

conformance(myCloud({ apiKey: process.env.MY_CLOUD_KEY! }));
```

The suite creates real sandboxes, tests the core and every capability you declared, and deletes what it made.
Pull requests for new providers are welcome; include a passing conformance run.

## Recover a persistent workspace

Use ordinary `failover` to choose a provider for a fresh sandbox. Moving an existing directory
also needs a saved disk, an exclusive writer and a durable record of which machine owns the data.

- With `boat({ exactStop: true })`, a pause asks Boat for a full disk scan. This can add seconds.
  For a handoff, finish writing the destination under exclusive ownership. Then call
  `requestBoatSave(boatClient, id, () => stopBoat(client, id, init, true), signal)`, where
  `boatClient.observe` reads the current sandbox. Pass its receipt as the last argument to
  `waitForBoatSave`. Keep the source if the receipt is absent or polling returns null.
  The disk must be running before a new graceful stop. Only provider timestamps are compared.
  The Boat entry point also exports helpers for SDK users who need raw observations,
  start windows, streamed snapshot folders and signed uploads.
- `persistentE2B` from `@invertix/open-sb/e2b` runs a private Linux template. Supply `template`,
  `sshPort` (a WebSocket bridge to sshd) and `viewer: { port, command }`. The command runs as
  `user` and prints the noVNC password on its last line. The image must provide that account,
  its SSH directory, an Ed25519 host key and the viewer. Keep URLs, passwords and traffic
  headers on a trusted server. The viewer password is in the URL fragment.
  Pin the returned SSH host key. A timeout pauses the sandbox.
  Use a unique lowercase alphanumeric or hyphenated key per create, at most 255 characters.
- Use `recoveryProbes(store)` to share health checks by provider, account, region and operation.
  Reserve and publish atomically. A stale writer must lose its generation. A null result is
  inconclusive. Keep snapshot contents and sandbox identifiers private to each request.
- `seedFromSnapshot` checks the source identity and completion status. Use `transferArchive`
  for a streamed return. `checkpointHandoff` freezes the source, transfers, publishes and checks
  the destination save. On failure it tries to unfreeze the source. Persist the new owner before
  discarding the old one. Handle worker crashes, failed cleanup and retries in the application.

### Linux guest commands

`linuxWorkspace({ root, dedicatedUid, transportUid, exclude })` generates privileged shell commands
for **dedicated disposable guests only**. Never run these commands on a shared host. Pack suspends
all processes of the dedicated UID. Merge terminates stale processes of that UID on the destination.
The transport account needs passwordless sudo. Use matching UID and GID per account, GNU tar,
coreutils, procps, util-linux, Python 3 and a filesystem supporting hard links and renameat2 exchange.

Use trusted absolute paths, a root-owned parent directory, a unique archive path under a trusted
directory and a fresh direct child name for each machine. Only transfer archives from a trusted source.
Pass excluded top-level entry names in `exclude`. Call `seedCommand` once before attaching a guest,
then `packCommand` on the source and `mergeCommand` on the destination. On failure run
`unfreezeCommand` on the source. Unchanged seeded files preserve newer destination edits. Conflicts
retain the destination version under a sibling `.boat-…` name. For restored disks pass the snapshot ID
and timestamp in milliseconds, or null for unknown time. The original tree under
`.return-<destination>/<source>` makes interrupted publishes repeatable. A source named `work` uses
`.original-work` because `work` holds temporary files. Retire the saved tree only after
the durable switch, before reusing a source name. Running processes and sessions stay on their guest.

Seeding installs the baseline before publishing the workspace. A pending `.seeding` tree keeps an
interrupted baseline out of later transfers. Retry a failed seed before attaching a guest. An edited
source directory mode wins on return. Unchanged modes preserve destination edits. Replacement uses
the incoming modes. Older baselines without mode information keep existing modes on a normal merge.

## How it compares

Other projects wrap many sandbox providers too, notably [Sandbox SDK](https://github.com/opencoredev/sandbox-sdk)
and [ComputeSDK](https://github.com/computesdk/computesdk). They focus on a rich API for one sandbox at a
time. open-sb focuses on running a fleet across providers:

- **A config with requirements.** Your app states which capabilities it needs, and open-sb proves every
  listed provider has them, at type-check, at startup and with `open-sb check` in CI.
- **Failover.** Providers are tried in order and only outages move on, so a second provider is a real backup.
- **One bar for every provider.** The same conformance suite runs against each real service, so claims are tested, not trusted.

## Playground

A local dashboard for trying providers side by side. Pick a few providers and run the same test on all of
them, each in its own column:

- **Speed:** create, first command, command round trips, a 1 MiB file write and read, pause, resume, destroy.
- **Live stream:** a background process prints a line every 200 ms; see how fast lines arrive from each provider.
- **Desktop:** an embedded live desktop with connection status, fullscreen, reconnect and optional mouse and
  keyboard control. E2B and Daytona stream over a VNC WebSocket; viewer-only providers use an iframe.
  Sessions default to 10 minutes and clean up their sandboxes when stopped or expired.
- **Agent:** a Claude or OpenAI agent works through tasks inside each sandbox (code and tests, an HTTP server,
  git, data analysis on a 200k-row CSV, a headless browser, a PDF report and chart, ffmpeg, a webhook
  service), and a check afterwards says whether it passed, with time, turns, tokens and cost. A live terminal
  shows every step, with the desktop and port 8080 embedded where the provider offers them without credentials.
- **Load:** many sandboxes at once, with success rate, errors and latency spread.
- **Workloads:** no model: 1, 10 and 50 MiB files written and read back with sha256 checks and MB/s, a file and
  a background process across pause and resume, forks from a snapshot, and isolation (internet, reaching this
  machine, secrets in the environment, root or not).
- **Capabilities:** what each provider declares, and a quick check of the core interface.

```sh
pnpm run playground      # builds the UI if needed, then open http://127.0.0.1:4317 (PORT changes the port)
pnpm run playground:dev  # UI development: Vite on 127.0.0.1:5317, proxying to a running playground
```

The UI is a React app (Vite, Tailwind CSS and shadcn/ui) in `playground/web`; the server serves its build.

Click a provider to enter its keys, test the connection and save them; no restart needed. Saved keys go to
`~/.config/open-sb/credentials.json` with 0600 permissions and win over environment variables. Keys can also
come from the same environment variables as the conformance tests (for example `E2B_API_KEY`). The agent test
needs a Claude API key (the "Claude key" button, `ANTHROPIC_API_KEY`, or an `ant auth login` profile) or, for
OpenAI models, an OpenAI API key (the "OpenAI key" button or `OPENAI_API_KEY`). Docker
works when it is running. Keys stay on the server and are never sent back to the page.

The agent, load and workloads tests can spend real money: the agent test calls a model API, the load test
creates many sandboxes at once and the workloads fork section several, so they ask before starting. Every sandbox the playground creates is labelled
`open-sb.playground` and destroyed when its run ends or is cancelled; "Clean up sandboxes" removes any left over.

Third-party code: six blocks from [Bencho](https://github.com/cabralorenzo/bencho) (MIT) in
`playground/web/src/bencho/`, with its licence: Slide to confirm, Rolling counter, Context meter, Checklist,
Dynamic island and Label input. They are modified to take real data (each change is marked "open-sb change").
The desktop viewer loads [noVNC](https://github.com/novnc/noVNC) (MPL-2.0) on demand.

### Daytona desktop

Use a default Daytona snapshot, add `DAYTONA_API_KEY` through the playground or environment, select Daytona,
and open **Desktop → Start desktop**. The optional demo opens a clock and input test in the sandbox's browser
so you can see changing pixels and test control. The Live stream and Agent tabs also show Daytona desktops.

`daytona().desktop(id)` starts Computer Use and returns a `DesktopConnection` with `url`, `websocketUrl` and
`expiresAt`. These URLs contain expiring access credentials; pass them only to authorized viewers. The API key
stays on the server. Call `desktop(id)` again to renew access; the playground does this for reconnects and before
expiry. Custom images need the desktop packages installed. See [setup, protocol and live verification](docs/daytona-desktop.md).

### E2B desktop

Add `E2B_API_KEY` through the playground or environment, select E2B, and open **Desktop → Start desktop**. The
playground creates E2B desktop sandboxes from E2B's `desktop` template (`E2B_DESKTOP_TEMPLATE` changes it), in the
Desktop and Agent tabs; other tests keep the default `base` template, which has no desktop.

`e2b().desktop(id)` starts Xvfb, XFCE, x11vnc and noVNC in the sandbox when they are not running yet, and returns a
`DesktopConnection` with `url`, `websocketUrl` and the VNC `password` (also in `url`'s fragment). Calling it again
returns the same stream, also after pause and resume. On a sandbox with private traffic (`publicTraffic: false`, the
default for E2B projects created since October 30, 2026) it also returns `headers`, which a browser cannot send:
the playground relays such desktops through its own WebSocket. See [setup, protocol and live verification](docs/e2b-desktop.md).

## Status

Early. The interface may still change before 1.0. Every provider is built against its official SDK or API and
has unit tests. Docker, Agent37 and E2B pass the live conformance suite, and Boat passes 7 of 11 tests (the rest need
a key with more permissions). The other 13 have their live runs next; the table above shows where each stands.
E2B's run includes the desktop check. Daytona's and E2B's desktop streaming, input, reconnect and pause/resume
have also been verified with real sandboxes locally.
The package is not on npm yet: it ships TypeScript sources, and a JavaScript build comes with the first release.

## Development

Node 22.18 or later runs the TypeScript directly.

```sh
pnpm install
pnpm run check         # types
pnpm test              # unit tests, no services needed
pnpm run test:docker     # live conformance against local Docker, no account needed
pnpm run test:e2b        # any provider: creates real sandboxes; the key it needs is named at the
                         # top of test/<provider>.conformance.ts
pnpm run graphic         # redraws assets/providers.svg from the providers' capabilities
```

## License

[MIT](LICENSE), by [Invertix](https://invertix.ai).
