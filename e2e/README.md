# Forumall end-to-end tests

Playwright suite that drives the real SolidJS client against a real, ephemeral
`@forumall/server`. Each test boots its own single provider on a random port
against a throwaway temp `DATA_DIR`, serves the production-built web bundle
(`packages/web/dist`), runs the flow, then tears the server down and removes the
temp dir. Nothing is shared between tests except the one-per-worker web build.

## Specs

- `tests/auth.spec.ts` — connect / register / device keys / logout + revocation.
- `tests/groups.spec.ts` — group + channel CRUD, tiers, join policies, invites.
- `tests/chat.spec.ts` — live messaging, reactions, typing, edit/delete, media.
- `tests/chat-scroll.spec.ts`, `tests/chat-pending.spec.ts` — the message list
  when an event lands at an awkward moment. Frames are held back
  (`harness/held-frames.ts`) to put the page in that state on purpose.
- `tests/dms.spec.ts` — §7.4 / §8.3 direct messages across two users.
- `tests/send-identity.spec.ts` — opening another conversation, or switching
  account, between a click and the request it signs (`harness/held-key-reads.ts`);
  `tests/send-identity-sign-ins.spec.ts` — the same with a second tab signing in
  or out, or the account signing in again.
- `tests/client-sessions.spec.ts` — one browser's tabs: a stale-tab guest claim, a
  second Log out click, another tab's logout or claim (also with storage full),
  and answers that arrive after their sign-in or Home page ended.
- `tests/social.spec.ts` — profiles / follows / social graph.
- `tests/feed.spec.ts` — home + discover feed (the discover feed is gated, see
  `ENABLE_DISCOVER_FEED` below).
- `tests/calls.spec.ts`, `tests/calls-two-providers.spec.ts` — calls (§9) in
  real Chrome: a voice channel's mesh call, a resume after the socket drops
  (cut through `page.routeWebSocket`), a direct call from ring to hang-up, and a
  member of another provider joining over a direct WebSocket. Each asserts every
  peer connection reaches `connected` and the other side's microphone track
  arrives (`harness/calls.ts`, read through the `__forumall_call` hook). They
  run in the `calls` Playwright project, the only one launched with Chrome's
  fake camera and microphone (`--use-fake-device-for-media-stream`,
  `--use-fake-ui-for-media-stream`), against providers booted with
  `CALLS_ENABLED=true` and `ICE_SERVERS=[]` (loopback host candidates only).
- `tests/journey.spec.ts` — **consolidated single-provider smoke**: one test that
  walks register → create group → create channel → post → second user joins and
  sees it live → react → edit/delete → DM, proving the whole stack is wired
  together. The per-feature specs above own the exhaustive coverage.

## Running

From the repo root:

```sh
bun run test:e2e      # the full Playwright suite (builds the web bundle first)
bun run test:all      # bun test (unit/integration) across packages + the e2e suite
```

or from this directory:

```sh
bunx playwright test                 # whole suite
bunx playwright test tests/journey.spec.ts   # just the smoke journey
bunx playwright test tests/calls             # just the calls specs
```

Run Playwright from this directory (or through `bun run test:e2e`): invoked from
the repo root with `-c e2e`, `bunx` picks up a second copy of `@playwright/test`
and no test loads.

The harness builds `packages/web/dist` once per worker process before the first
test boots a server, so a clean checkout needs no manual build step.

## Browser channel caveat

This environment's OS is newer than the Playwright-bundled Chromium build
supports, so the downloadable `chromium` is unavailable. The config therefore
drives the **system-installed Google Chrome** via the `chrome` channel
(`/usr/bin/google-chrome`). On a CI image where the bundled Chromium works (or a
different system browser is installed), override the channel:

```sh
PW_CHANNEL=chromium bun run test:e2e   # once Playwright supports the OS
PW_CHANNEL=msedge   bun run test:e2e   # or any other installed channel
```

CI must have a matching browser available — either install Google Chrome and
keep the default `chrome` channel, or run `bunx playwright install chromium` and
set `PW_CHANNEL=chromium`.

## Env knobs

| Var | Default | Purpose |
| --- | --- | --- |
| `PW_WORKERS` | `4` | Worker-pool cap. Each worker boots its own heavyweight server, so the pool is capped (below the default ~½-core fan-out) to avoid oversubscribing a high-core machine and flaking on boot/registration timeouts. Lower it on small CI runners. |
| `PW_CHANNEL` | `chrome` | Playwright browser channel (see the caveat above). |
| `ENABLE_DISCOVER_FEED` | unset (OFF → 404) | Server feature toggle for the discover feed. The feed spec boots a server with this set; off by default. |
| `WS_PING_INTERVAL_MS` | `1000` | WS heartbeat interval the harness pins so presence/idle e2e observes disconnect→offline quickly. |
| `WS_IDLE_TIMEOUT_MS` | `3000` | WS idle-sweep timeout (fallback for ungraceful drops). |
| `CALLS_ENABLED` / `ICE_SERVERS` / `CALLS_RESUME_GRACE_MS` | server defaults | Call settings passed to a booted provider; the calls specs set them through `bootServer` / `startTwoProviders` (`CALLS_ENV` in `harness/calls.ts`). |

## Setup / teardown

Setup and teardown are deterministic and per-test:

- a free TCP port is chosen by binding to `:0` (`harness/boot-server.ts`),
- `DATA_DIR` is a fresh `mkdtemp` dir, removed on stop (and on boot-timeout /
  early-exit error paths too),
- the server child is killed (`SIGTERM`, `SIGKILL` on timeout) when the
  `appServer` fixture tears down,
- each spec closes its second browser context (user B) at the end.

The Playwright process exits cleanly with no leaked servers, sockets, or temp
dirs.
