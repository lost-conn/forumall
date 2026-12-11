/**
 * Env-driven server configuration.
 *
 * Self-host requirement: the provider MUST boot with **no env vars set**. Every
 * value has a sensible default, so `bun run src/index.ts` works out of the box
 * and writes its state under `./data`. All values are parsed/validated with Zod
 * and exposed as a typed, immutable {@link Config}.
 */
import { join } from "node:path";
import { type IceServer, IceServerSchema, canonicalAuthority } from "@forumall/shared";
import { z } from "zod";

import { parseDomain, resolveDomain } from "./domain.ts";
import {
  isBlankMediaOrigin,
  mediaOriginSpellings,
  parseFormerMediaOrigins,
  parseMediaOrigin,
} from "./media-origin.ts";

/** Coerce a possibly-undefined env string into a positive int port. */
const PortSchema = z.coerce.number().int().min(1).max(65535);

/**
 * `schema`, with a blank value (compose's `${NAME:-}`) read as unset rather
 * than coerced to 0.
 */
function blankAsUnset<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((v) => (typeof v === "string" && v.trim() === "" ? undefined : v), schema);
}

/**
 * Parse a feature-flag env var into a boolean. Accepts the usual truthy/falsy
 * spellings; an unset/empty value is left `undefined` so the schema `.default()`
 * applies (default OFF). Anything unrecognized is rejected at boot.
 */
const BoolEnvSchema = blankAsUnset(
  z
    .union([z.boolean(), z.enum(["true", "1", "yes", "on", "false", "0", "no", "off"])])
    .transform((v) => v === true || v === "true" || v === "1" || v === "yes" || v === "on")
    .optional(),
);

const RawEnvFields = z.object({
  PORT: PortSchema.default(3000),
  /**
   * Public authority for this provider (the OFSCP signing authority / `iss`).
   * Defaults to `localhost:<PORT>` when unset — fine for local testing, wrong for
   * a real federated deployment. The `.env.example` placeholder `forum.example.com`
   * is treated as unset (see {@link loadConfig}) so a half-configured `.env`
   * doesn't silently sign under a fake domain. Any spelling of an authority is
   * taken, and only its canonical one (§2.2) is used (`domain.ts`).
   */
  DOMAIN: z
    .string()
    .transform((value, ctx) => {
      const { domain, error } = parseDomain(value);
      if (domain !== undefined) return domain;
      // Fatal: the settings that are checked against DOMAIN cannot be.
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: error, fatal: true });
      return z.NEVER;
    })
    .optional(),
  /**
   * Optional second origin (`https://host[:port]`) on which this process serves
   * uploads and nothing else, told apart by `Host` (§5.8; `media-origin.ts`).
   * Unset or blank → uploads are served under DOMAIN.
   */
  MEDIA_ORIGIN: z.string().optional(),
  /**
   * Former values of MEDIA_ORIGIN, separated by spaces: they keep serving
   * uploads, and nothing else. See `media-origin.ts`.
   */
  FORMER_MEDIA_ORIGINS: z.string().default(""),
  /** Root directory for all server-owned state (db + media). */
  DATA_DIR: z.string().min(1).default("./data"),
  /** Override for the media directory; defaults to `${DATA_DIR}/media`. */
  MEDIA_DIR: z.string().min(1).optional(),
  /** Override for the sqlite file; defaults to `${DATA_DIR}/forumall.sqlite`. */
  DB_PATH: z.string().min(1).optional(),
  /**
   * Directory of the operator's control socket (`operator/control-socket.ts`),
   * accessible to the server's user only; defaults to `${DATA_DIR}/operator`.
   */
  OPERATOR_SOCKET_DIR: blankAsUnset(z.string().min(1).optional()),
  /**
   * Maximum attachment upload size in bytes, advertised in discovery as
   * `capabilities.limits.maxUploadBytes` (§3.1, §6) and enforced on upload.
   * Defaults to 25 MiB. It also sets the request body limits, applied before
   * a body is buffered (`http/body-limits.ts`): an upload body may be
   * 2 × this (file + thumbnail) + 64 KiB, any other request body the larger
   * of `WS_MAX_FRAME_BYTES` and 1 MiB.
   */
  MAX_UPLOAD_BYTES: z.coerce.number().int().min(0).default(26_214_400),
  /**
   * Optional admin contact published in discovery (`provider.contact`), e.g.
   * `mailto:admin@example.social`. Omitted from the document if unset.
   */
  CONTACT: z.string().min(1).optional(),
  /**
   * Provider admins (Forumall extension, not OFSCP): comma-separated bare
   * handles that are treated as instance administrators. A handle listed here is
   * promoted to admin on registration (regardless of registration order) and is
   * always treated as admin by `isProviderAdmin` even if its `users.is_admin`
   * flag was never persisted. Parsed into trimmed, lowercased, non-empty,
   * de-duplicated entries. Empty (default) → only the first registrant (the
   * instance owner) becomes admin.
   */
  ADMIN_HANDLES: z.string().default(""),

  // --- Abuse resistance (§4.1.5, reconciliation #26) -----------------------
  /**
   * Trust the `X-Forwarded-For` header (its RIGHTMOST hop) for client-IP
   * resolution used by rate limiting. Default `false`: always use the raw TCP
   * peer address, which a caller cannot spoof. Only set `true` when this
   * process is reachable ONLY through a reverse proxy you control that
   * appends to (never blindly forwards) the header — e.g. the bundled
   * Caddy in front of the self-host Docker Compose, or jkbase if it also
   * proxies in front of Caddy for a given deployment. See `http/client-ip.ts`
   * for the full reasoning; getting this wrong in the "trust" direction with
   * no such proxy in front makes the limiter trivially bypassable.
   */
  TRUST_PROXY: BoolEnvSchema.default(false),
  /**
   * Master switch for auth rate limiting (§4.1.5 SHOULD). Default `true`. Set
   * `false` to disable entirely — e.g. a test harness that isn't itself
   * exercising rate limiting, or a self-host operator who has their own
   * limiting in front and doesn't want a second layer.
   */
  RATE_LIMIT_ENABLED: BoolEnvSchema.default(true),
  /** Max `/api/auth/register` hits per key (IP or handle) per window. Default 5. */
  RATE_LIMIT_REGISTER_MAX: z.coerce.number().int().min(1).default(5),
  /** `/api/auth/register` window length in seconds. Default 60. */
  RATE_LIMIT_REGISTER_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
  /** Max `/api/auth/login` hits per key (IP or handle) per window. Default 10. */
  RATE_LIMIT_LOGIN_MAX: z.coerce.number().int().min(1).default(10),
  /** `/api/auth/login` window length in seconds. Default 60. */
  RATE_LIMIT_LOGIN_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
  /**
   * Max `/api/auth/device-keys` (registration) hits per key (IP, or handle
   * once resolved from the bootstrap token) per window. Default 10.
   */
  RATE_LIMIT_DEVICE_KEYS_MAX: z.coerce.number().int().min(1).default(10),
  /** `/api/auth/device-keys` window length in seconds. Default 60. */
  RATE_LIMIT_DEVICE_KEYS_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
  /**
   * Max `/api/auth/recover` hits per client (IP) per window. Default 5. Keyed
   * by the client only, never by the handle requested, so the limit reveals
   * nothing about any account (§4.1.3).
   * Not wired to a route yet (reconciliation #27 — no recovery endpoint), but
   * configured ready for it.
   */
  RATE_LIMIT_RECOVER_MAX: z.coerce.number().int().min(1).default(5),
  /** `/api/auth/recover` window length in seconds. Default 60. */
  RATE_LIMIT_RECOVER_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
  /**
   * Max `call.join` commands per actor per window (§9.9 MAY), so a client cannot
   * flood a channel's subscribers with `call.participant` events. Generous by
   * default: 30 per minute.
   */
  RATE_LIMIT_CALL_JOIN_MAX: z.coerce.number().int().min(1).default(30),
  /** `call.join` window length in seconds. Default 60. */
  RATE_LIMIT_CALL_JOIN_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
  /**
   * Max `call.signal` commands per call participant per window (§9.9 MAY). §9.9
   * requires at least 50 in any one second (trickle ICE sends bursts) and
   * recommends at least 20 per second sustained, so the default is 60 per
   * 1-second window: two adjacent fixed windows can then absorb any 50 signals
   * that straddle a boundary, and 60/s clears the sustained floor. Lowering it
   * below 50 per second makes the host non-conformant.
   */
  RATE_LIMIT_CALL_SIGNAL_MAX: z.coerce.number().int().min(1).default(60),
  /** `call.signal` window length in seconds. Default 1. */
  RATE_LIMIT_CALL_SIGNAL_WINDOW_SECONDS: z.coerce.number().int().min(1).default(1),
  /**
   * Max `call.update` commands per actor per window (§9.9 MAY). Each accepted
   * one can fan a `call.participant` event out to the channel's subscribers, so
   * this bounds that; generous for a client toggling mute and camera. Default
   * 30 per 10 seconds.
   */
  RATE_LIMIT_CALL_UPDATE_MAX: z.coerce.number().int().min(1).default(30),
  /** `call.update` window length in seconds. Default 10. */
  RATE_LIMIT_CALL_UPDATE_WINDOW_SECONDS: z.coerce.number().int().min(1).default(10),
  /**
   * Max direct calls (rings) one caller may start per window (§9.9 SHOULD), on
   * top of the `call.join` limit. Default 10 per minute.
   */
  RATE_LIMIT_CALL_RING_MAX: z.coerce.number().int().min(1).default(10),
  /** Ring window length in seconds. Default 60. */
  RATE_LIMIT_CALL_RING_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),
  /**
   * Max rings from one caller to one callee per window (§9.9 SHOULD), so nobody
   * is rung over and over. Default 3 per minute.
   */
  RATE_LIMIT_CALL_RING_PAIR_MAX: z.coerce.number().int().min(1).default(3),
  /** Caller–callee ring window length in seconds. Default 60. */
  RATE_LIMIT_CALL_RING_PAIR_WINDOW_SECONDS: z.coerce.number().int().min(1).default(60),

  // --- Argon2id password-hashing cost (§4.1.4) ----------------------------
  // Secure-by-default: the defaults equal the spec MINIMUMS, and the schema
  // refuses to go below them. Operators may raise (never lower) the cost.
  /** Argon2id memory cost in KiB. Default + minimum 65536 (= 64 MiB, §4.1.4). */
  ARGON2_MEMORY_KIB: z.coerce.number().int().min(65_536).default(65_536),
  /** Argon2id iterations (time cost). Default + minimum 3 (§4.1.4). */
  ARGON2_ITERATIONS: z.coerce.number().int().min(3).default(3),
  /** Argon2id parallelism. Default + minimum 4 (§4.1.4). */
  ARGON2_PARALLELISM: z.coerce.number().int().min(4).default(4),

  /**
   * Bootstrap-token TTL in seconds (§4.2). RECOMMENDED 300. Configurable so
   * tests can use a tiny TTL to exercise expiry; defaults to 300.
   */
  BOOTSTRAP_TTL_SECONDS: z.coerce.number().int().min(1).default(300),

  /**
   * `cache_until` window for the public keys endpoint (§4.6) in seconds. The
   * spec recommends keeping this short to bound revocation latency (§4.7.1,
   * ≤1 hour); default 3600. Capped at 1 hour so an operator cannot accidentally
   * make stale revocations linger.
   */
  USER_KEYS_CACHE_SECONDS: z.coerce.number().int().min(1).max(3600).default(3600),

  /**
   * Chat edit window in seconds (§5.3, §7.1): how long after creation a
   * `message`, `memo` or DM remains editable, surfaced as
   * `permissions.editUntil`. Edits (REST and WS) enforce it; the store stamps
   * `edit_until` at create time.
   * Default 900 (15 min); configurable so tests can use a tiny/large window.
   */
  MESSAGE_EDIT_WINDOW_SECONDS: z.coerce.number().int().min(0).default(900),

  /**
   * Edit window for `article` messages in seconds (§7.1: providers SHOULD give
   * articles a longer window than chat, or none). Unset or empty (the default)
   * means no limit: an article carries no `permissions.editUntil` and its author
   * may edit it at any time. When set it must be >= `MESSAGE_EDIT_WINDOW_SECONDS`
   * (the cross-field check in {@link RawEnvSchema}). Chat types (`message`,
   * `memo`) and DMs always use `MESSAGE_EDIT_WINDOW_SECONDS`.
   */
  ARTICLE_EDIT_WINDOW_SECONDS: blankAsUnset(z.coerce.number().int().min(0).optional()),

  /**
   * How long an upload nothing has referenced yet is kept, in seconds (§5.8:
   * at least 24 hours, so a smaller value is rejected). Default 86400.
   */
  MEDIA_PENDING_SECONDS: blankAsUnset(z.coerce.number().int().min(86_400).default(86_400)),

  /**
   * How long an upload outlives its last reference, in seconds, counted from
   * the sweep that first sees it unreferenced; a sweep after that removes it.
   * The maxima of this and the sweep interval keep the total within the 24
   * hours §5.8 RECOMMENDS. Default 3600.
   */
  MEDIA_RELEASE_GRACE_SECONDS: blankAsUnset(
    z.coerce.number().int().min(0).max(43_200).default(3600),
  ),

  /** How often unreferenced uploads are looked for, in seconds. Default 900. */
  MEDIA_SWEEP_INTERVAL_SECONDS: blankAsUnset(
    z.coerce.number().int().min(1).max(21_600).default(900),
  ),

  /**
   * Max number of post-cursor messages the WS resume path will replay per
   * channel on `subscribe` with a `since` cursor (§7.1 "Resuming after a
   * disconnect"). If the gap exceeds this cap the channel is reported in the
   * `subscribed` ack's `truncated` array and the client falls back to REST
   * history (§7.2). Default 500; configurable so tests can exercise truncation
   * with a tiny cap.
   */
  MAX_RESUME_REPLAY: z.coerce.number().int().min(0).default(500),

  /**
   * Typing-indicator auto-expiry window in ms (§7.1 "Typing indicators"). A
   * `typing.start` auto-expires into a `stop` after this long without a
   * refreshing `typing.start`. Spec RECOMMENDED ~6s; default 6000. Configurable
   * so tests can use a tiny value to exercise expiry quickly.
   */
  TYPING_TIMEOUT_MS: z.coerce.number().int().min(1).default(6000),

  /**
   * Largest WebSocket frame accepted, in bytes (§7.1 "Close codes"). A larger
   * frame closes the connection with `1009` — the WebSocket counterpart of the
   * REST `413` (§2.5). Default 1 MiB.
   */
  WS_MAX_FRAME_BYTES: z.coerce.number().int().min(1024).default(1_048_576),

  /**
   * Per-connection subscription cap (§7.1 "Delivery, ordering & limits"). A
   * `subscribe` that would take the connection past it is refused as a whole
   * with `subscription_limit` (409). Default 1000.
   */
  WS_MAX_SUBSCRIPTIONS: z.coerce.number().int().min(1).default(1000),

  /**
   * Per-actor cap on live authenticated WebSocket connections, across devices
   * (§7.1 "Close codes"). A handshake past it gets `error` `too_many_requests`
   * in place of `authenticated`, then close `1013`. Default 20.
   */
  WS_MAX_CONNECTIONS_PER_ACTOR: z.coerce.number().int().min(1).default(20),

  /**
   * Federation allow-list (§8 Authorization): comma-separated remote provider
   * domains permitted to federate. **Empty by default → open** (every non-denied
   * domain is allowed). When non-empty, ONLY the listed domains may federate.
   * Domains are matched case-insensitively after default-port stripping.
   */
  FEDERATION_ALLOW: z.string().default(""),

  /**
   * Federation deny-list (§8 Authorization): comma-separated remote provider
   * domains blocked from federating. **Empty by default → none denied.** Deny
   * wins over the allow-list (a domain on both is denied). Disallowed peers get a
   * `403` before any remote key fetch happens.
   */
  FEDERATION_DENY: z.string().default(""),

  /**
   * Known-providers feature toggle (§8.6, OPTIONAL/MAY). When `false` (default)
   * this provider maintains no shareable peer list: `GET /api/providers` returns
   * **404** and discovery advertises `capabilities.discovery.sharesKnownProviders:
   * false`. When `true`, the provider both maintains AND shares the list (v0.1
   * collapses "maintains" and "shares" into one flag), so `GET /api/providers`
   * serves it and discovery advertises `sharesKnownProviders: true`.
   */
  ENABLE_KNOWN_PROVIDERS: BoolEnvSchema.default(false),

  /**
   * Discovery-feed feature toggle (§11.2, OPTIONAL/MAY). When `false` (default)
   * `GET /api/discover` returns **404** and discovery advertises
   * `capabilities.discovery.discoverFeed: false`. When `true`, the provider
   * compiles a read-time feed of pointers to LOCAL `discoverable`-tier channels
   * (no feed is ever stored) and advertises `discoverFeed: true`.
   */
  ENABLE_DISCOVER_FEED: BoolEnvSchema.default(false),

  /**
   * Whether this provider offers Web Push (§10.3, OPTIONAL/MAY). When `false`,
   * every request to `/api/push/*` but a CORS preflight is a **404** and nothing
   * is pushed; stored subscriptions are kept for when it is turned on again.
   */
  ENABLE_WEB_PUSH: BoolEnvSchema.default(true),

  /**
   * Whether this provider hosts calls (§9). §9.1 is all or nothing: when `true`
   * discovery advertises `capabilities.calls`, `call` channels may be created,
   * the call commands are handled and the call REST routes answer (default).
   * When `false` none of that happens: a `call` channel create is `400`, every
   * `call.*` command an unsupported `bad_request` and every call route `404`
   * (§9.1).
   */
  CALLS_ENABLED: BoolEnvSchema.default(true),

  /**
   * The `mesh` topology's caps advertised in `capabilities.calls.mesh` and
   * enforced on every call (§9.1, §9.5). §9.1: a provider SHOULD NOT advertise
   * more than 8 participants or 4 video tracks in `mesh`, so a larger value is
   * clamped to those.
   */
  CALLS_MESH_MAX_PARTICIPANTS: z.coerce.number().int().min(2).default(8),
  CALLS_MESH_MAX_VIDEO_TRACKS: z.coerce.number().int().min(0).default(4),

  /**
   * How long a dropped call participation stays suspended, waiting for a
   * `resume`, before it ends `disconnected` (§9.3), in ms. RECOMMENDED 15 s;
   * §9.3 caps it at 30 s, so a larger value is clamped to that.
   */
  CALLS_RESUME_GRACE_MS: z.coerce.number().int().min(1).default(15_000),

  /**
   * Largest `call.signal` `data` (an SDP description or ICE candidate), in
   * bytes of its JSON (§9.9 MAY cap, "no less than 64 KiB"); a larger signal is
   * answered `payload_too_large`. The floor is 64 KiB. When calls are on, the
   * WebSocket frame limit (`WS_MAX_FRAME_BYTES`) is raised to fit this cap.
   */
  CALLS_SIGNAL_MAX_BYTES: z.coerce.number().int().min(65_536).default(262_144),

  /**
   * How long a direct call rings before it ends `missed` (§9.7), in whole
   * seconds; advertised as `capabilities.calls.ringSeconds` (§9.1, RECOMMENDED
   * 45). It is also the `TTL` of the ring push (§10.3). 5 to 300.
   */
  CALLS_RING_SECONDS: z.coerce.number().int().min(5).max(300).default(45),

  /**
   * The ICE servers every `call.joined` carries (§9.4): a JSON array of
   * `{ urls, username?, credential? }`. Default: Google's public STUN server.
   * `[]` carries none (host candidates only). Static servers; TURN credentials
   * for a shared secret come from `TURN_URLS` + `TURN_SECRET` below.
   */
  ICE_SERVERS: blankAsUnset(z.string().default('[{"urls":"stun:stun.l.google.com:19302"}]')),
  /**
   * TURN server URLs (`turn:` / `turns:`), comma-separated or a JSON array of
   * strings. With `TURN_SECRET` set, every `call.joined` gets one more ICE
   * server with these URLs and short-lived credentials (coturn
   * `use-auth-secret` / TURN REST API).
   */
  TURN_URLS: blankAsUnset(z.string().optional()),
  /** The coturn `static-auth-secret` the TURN credentials are derived from. */
  TURN_SECRET: blankAsUnset(z.string().min(1).optional()),
  /** How long a TURN credential stays valid, in seconds. Default 3600. */
  TURN_TTL_SECONDS: blankAsUnset(z.coerce.number().int().min(1).default(3600)),

  /**
   * Serve the built web client (`webDir`) as static for non-API routes. `true`
   * (default) is the combined single-process mode. Set `false` for a
   * provider-only deployment (API + WS only) — non-API routes then 404 and the
   * client is hosted separately. Independent of `webDir` existing.
   */
  SERVE_STATIC: BoolEnvSchema.default(true),

  /**
   * Insecure-localhost federation transport (dev / self-host / testing only).
   * When `false` (default) the production federation transport is used: every
   * provider-to-provider fetch goes to `https://{domain}/...` over TLS. When
   * `true`, the DEFAULT federation transport rewrites a `https://localhost:<port>`
   * or `https://127.0.0.1:<port>` (and `[::1]`) target to `http://…` so two
   * providers can federate over loopback without TLS — e.g. the two-provider e2e
   * harness where each provider's `DOMAIN` is `localhost:<port>` served over http.
   * This NEVER affects a non-loopback host (production stays https-only) and is
   * gated off by default. Ignored when a custom `federationFetch` is injected.
   */
  FEDERATION_INSECURE_LOCALHOST: BoolEnvSchema.default(false),

  /**
   * DNS address-family preference for ALL outbound `fetch` (web-push delivery,
   * federation), applied at boot via Node/Bun `dns.setDefaultResultOrder`:
   *   - `ipv4first` (default) — resolve A (IPv4) before AAAA. Chosen as the
   *     default because common self-host targets (Firecracker microVMs, some
   *     PaaS sandboxes) NAT only IPv4: a dual-stack `fetch` that selects an
   *     unroutable AAAA address then fails (ECONNREFUSED / no route), which is
   *     exactly how Web Push to FCM/Mozilla dies on an IPv4-only-NAT host.
   *   - `verbatim` — use the resolver's order as-is (Node's modern default).
   *   - `ipv6first` — prefer AAAA.
   */
  DNS_RESULT_ORDER: z.enum(["ipv4first", "verbatim", "ipv6first"]).default("ipv4first"),

  /**
   * Override the DNS resolver(s) for ALL outbound lookups — comma-separated IPs,
   * applied at boot via `dns.setServers`. Empty (default) → use the system
   * resolver. Set this when the host has NO working resolver configured (e.g. a
   * microVM booted with kernel `ip=` autoconfig but no nameserver — outbound
   * hostnames then resolve to nothing and Web Push / federation can't connect);
   * point it at a reachable public resolver such as `1.1.1.1,8.8.8.8`.
   */
  DNS_SERVERS: z.string().default(""),

  /**
   * Optional forward proxy for outbound Web Push delivery (Bun `fetch`'s `proxy`
   * option). Set this when the host blocks DIRECT egress to the browser push
   * services (FCM / Mozilla / Apple / Windows) and only permits outbound through
   * a proxy. Unset (default) → direct connection. Example `http://10.0.0.2:3128`.
   */
  PUSH_PROXY: z.string().url().optional(),
});

/** {@link RawEnvFields} plus the checks that span more than one variable. */
const RawEnvSchema = RawEnvFields.superRefine((raw, ctx) => {
  const ice = parseIceServers(raw.ICE_SERVERS);
  if (ice.error !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ICE_SERVERS"], message: ice.error });
  }
  if (raw.TURN_URLS !== undefined) {
    const turn = parseTurnUrls(raw.TURN_URLS);
    if (turn.error !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["TURN_URLS"], message: turn.error });
    } else if (turn.urls.length > 0 && raw.TURN_SECRET === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["TURN_SECRET"],
        message: "is required when TURN_URLS is set",
      });
    }
  }
  const { domain } = resolveDomain(raw.DOMAIN, raw.PORT);
  const former = parseFormerMediaOrigins(raw.FORMER_MEDIA_ORIGINS, raw.MEDIA_ORIGIN, domain);
  if (former.error !== undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["FORMER_MEDIA_ORIGINS"],
      message: former.error,
    });
  }
  if (raw.MEDIA_ORIGIN !== undefined && !isBlankMediaOrigin(raw.MEDIA_ORIGIN, domain)) {
    const elsewhere = mediaOriginSpellings(undefined, raw.FORMER_MEDIA_ORIGINS, domain);
    const { error } = parseMediaOrigin(raw.MEDIA_ORIGIN, domain, elsewhere);
    if (error !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["MEDIA_ORIGIN"], message: error });
    }
  }
  // §7.1: articles SHOULD get a longer edit window than chat, or none. A set
  // article window shorter than the chat window would break that, so refuse it.
  if (
    raw.ARTICLE_EDIT_WINDOW_SECONDS !== undefined &&
    raw.ARTICLE_EDIT_WINDOW_SECONDS < raw.MESSAGE_EDIT_WINDOW_SECONDS
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["ARTICLE_EDIT_WINDOW_SECONDS"],
      message: `must be >= MESSAGE_EDIT_WINDOW_SECONDS (${raw.MESSAGE_EDIT_WINDOW_SECONDS}): articles get a longer edit window than chat, or none (leave it unset)`,
    });
  }
});

/** The outcome of parsing `ICE_SERVERS`: the servers, or what is wrong with it. */
function parseIceServers(
  text: string,
):
  | { readonly servers: readonly IceServer[]; readonly error?: undefined }
  | { readonly error: string; readonly servers?: undefined } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    return { error: `not valid JSON (${(e as Error).message})` };
  }
  const parsed = z.array(IceServerSchema).safeParse(json);
  if (!parsed.success) {
    return {
      error: `must be a JSON array of { urls, username?, credential? }: ${parsed.error.issues[0]?.message ?? "invalid"}`,
    };
  }
  return { servers: parsed.data };
}

/** Parse `TURN_URLS` (a JSON array of strings, or comma-separated) into `turn:`/`turns:` URLs. */
function parseTurnUrls(
  text: string,
):
  | { readonly urls: readonly string[]; readonly error?: undefined }
  | { readonly error: string; readonly urls?: undefined } {
  let urls: string[];
  if (text.trim().startsWith("[")) {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (e) {
      return { error: `not valid JSON (${(e as Error).message})` };
    }
    const parsed = z.array(z.string()).safeParse(json);
    if (!parsed.success) return { error: "a JSON value must be an array of strings" };
    urls = parsed.data.map((u) => u.trim()).filter((u) => u.length > 0);
  } else {
    urls = [...parseCsv(text)];
  }
  const bad = urls.find((u) => !/^turns?:\S+$/i.test(u));
  if (bad !== undefined) return { error: `"${bad}" is not a turn: or turns: URL` };
  return { urls };
}

/** Parse a comma-separated list into trimmed, non-empty, de-duplicated entries. */
function parseCsv(raw: string): readonly string[] {
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) seen.add(trimmed);
  }
  return Object.freeze([...seen]);
}

/** Parse a comma-separated list into trimmed, lowercased, non-empty, de-duplicated entries. */
function parseHandleList(raw: string): readonly string[] {
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim().toLowerCase();
    if (trimmed.length > 0) seen.add(trimmed);
  }
  return Object.freeze([...seen]);
}

/** Parse a comma-separated domain list into canonicalized, de-duplicated hosts. */
function parseDomainList(raw: string): readonly string[] {
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0) seen.add(canonicalAuthority(trimmed));
  }
  return Object.freeze([...seen]);
}

/** Argon2id cost parameters (§4.1.4). */
export interface Argon2Params {
  /** Memory cost in KiB. */
  readonly memoryKib: number;
  /** Iterations (time cost). */
  readonly iterations: number;
  /** Parallelism (lanes). */
  readonly parallelism: number;
}

/** Fixed-window limit for one auth endpoint (§4.1.5). */
export interface RateLimitWindow {
  /** Max hits per key (IP or handle) within the window. */
  readonly max: number;
  /** Window length in seconds. */
  readonly windowSeconds: number;
}

/** Auth rate-limit configuration (§4.1.5, reconciliation #26). See `provider/ratelimit.ts`. */
export interface RateLimitConfig {
  /** Master switch; `false` disables all auth rate limiting. */
  readonly enabled: boolean;
  readonly register: RateLimitWindow;
  readonly login: RateLimitWindow;
  readonly deviceKeys: RateLimitWindow;
  /** Not wired to a route yet (reconciliation #27), configured ready for it. */
  readonly recover: RateLimitWindow;
  /** `call.join` per actor (§9.9). */
  readonly callJoin: RateLimitWindow;
  /** `call.signal` per call participant (§9.9). */
  readonly callSignal: RateLimitWindow;
  /** `call.update` per actor (§9.9). */
  readonly callUpdate: RateLimitWindow;
  /** Direct calls started per caller (§9.9). */
  readonly callRing: RateLimitWindow;
  /** Direct calls started per caller–callee pair (§9.9). */
  readonly callRingPair: RateLimitWindow;
}

/** Room for a `call.signal` frame's envelope and fields around its payload, bytes. */
const SIGNAL_FRAME_OVERHEAD_BYTES = 4096;
/** §9.1: the most a provider SHOULD advertise for `mesh`. */
export const MESH_MAX_PARTICIPANTS = 8;
export const MESH_MAX_VIDEO_TRACKS = 4;
/** §9.3: the longest a suspended participation may wait for a resume, ms. */
export const MAX_CALL_RESUME_GRACE_MS = 30_000;

/** Fully-resolved, validated server configuration. */
export interface Config {
  readonly port: number;
  /** This provider's authority (DOMAIN), always in its canonical spelling (§2.2). */
  readonly domain: string;
  /**
   * True when {@link domain} was NOT supplied by the operator and fell back to
   * the `localhost:<port>` default. The signing authority / `iss` then binds to
   * loopback, which is fine for local testing but breaks a real federated
   * deployment — so the boot log surfaces a warning when this is set. See
   * {@link loadConfig}.
   */
  readonly domainIsDefault: boolean;
  /**
   * The origin uploads are issued and served on (`https://host[:port]`, §5.8),
   * absent when that is DOMAIN's. See `media-origin.ts`.
   */
  readonly mediaOrigin?: string;
  /** Origins uploads were issued on before; still media hosts. See `media-origin.ts`. */
  readonly formerMediaOrigins: readonly string[];
  readonly dataDir: string;
  /** Directory of the operator's control socket (`operator/control-socket.ts`). */
  readonly operatorSocketDir: string;
  readonly mediaDir: string;
  readonly dbPath: string;
  /**
   * Directory of the built web client served as static for non-API routes.
   * Configurable so tests can point it at a temp dir; if it does not exist the
   * app still boots (static routes just 404).
   */
  readonly webDir: string;
  /** Whether to serve `webDir` as static (combined mode); `false` = provider-only. */
  readonly serveStatic: boolean;
  /** Max attachment upload size in bytes (advertised + enforced). */
  readonly maxUploadBytes: number;
  /** Optional admin contact for discovery; omitted when unset. */
  readonly contact?: string;
  /**
   * Provider-admin handles (Forumall extension): bare handles promoted to
   * instance administrator on registration and always treated as admin by
   * `isProviderAdmin`. Trimmed, lowercased, de-duplicated. Empty → only the
   * first registrant becomes admin. See {@link isProviderAdmin}.
   */
  readonly adminHandles: readonly string[];
  /**
   * Trust `X-Forwarded-For` (rightmost hop) for rate-limit client-IP
   * resolution. Default `false` — see the `TRUST_PROXY` env doc.
   */
  readonly trustProxy: boolean;
  /** Auth rate limiting (§4.1.5, reconciliation #26). See `provider/ratelimit.ts`. */
  readonly rateLimit: RateLimitConfig;
  /** Argon2id password-hashing cost (§4.1.4); env-validated to spec minimums. */
  readonly argon2: Argon2Params;
  /** Bootstrap-token TTL in seconds (§4.2). */
  readonly bootstrapTtlSeconds: number;
  /** `cache_until` window for the public keys endpoint in seconds (§4.6). */
  readonly userKeysCacheSeconds: number;
  /** Chat (`message`/`memo`/DM) edit window in seconds (§5.3); `permissions.editUntil`. */
  readonly messageEditWindowSeconds: number;
  /** `article` edit window in seconds (§7.1); `null` = no limit (no `editUntil`). */
  readonly articleEditWindowSeconds: number | null;
  /** Minimum age at which a never-referenced upload is removed, seconds (§5.8). */
  readonly mediaPendingSeconds: number;
  /** How long an upload outlives its last reference, seconds (§5.8). */
  readonly mediaReleaseGraceSeconds: number;
  /** Interval between sweeps for unreferenced uploads, seconds. */
  readonly mediaSweepIntervalSeconds: number;
  /** Max post-cursor messages the WS resume path replays per channel (§7.1). */
  readonly maxResumeReplay: number;
  /** Typing-indicator auto-expiry window in ms (§7.1 "Typing indicators"). */
  readonly typingTimeoutMs: number;
  /** Largest accepted WebSocket frame, bytes; larger closes `1009` (§7.1). */
  readonly wsMaxFrameBytes: number;
  /** Per-connection subscription cap (§7.1); past it → `subscription_limit`. */
  readonly wsMaxSubscriptions: number;
  /** Per-actor live WS connection cap (§7.1); past it → `too_many_requests` + `1013`. */
  readonly wsMaxConnectionsPerActor: number;
  /**
   * Federation allow-list (§8): canonicalized domains permitted to federate.
   * Empty → open (all non-denied domains allowed). See {@link isProviderAllowed}.
   */
  readonly federationAllow: readonly string[];
  /**
   * Federation deny-list (§8): canonicalized domains blocked from federating.
   * Deny wins over the allow-list. Empty → none denied.
   */
  readonly federationDeny: readonly string[];
  /**
   * Known-providers feature toggle (§8.6). When false (default) `GET
   * /api/providers` 404s and discovery advertises `sharesKnownProviders: false`.
   */
  readonly enableKnownProviders: boolean;
  /**
   * Discovery-feed feature toggle (§11.2). When false (default) `GET
   * /api/discover` 404s and discovery advertises `discoverFeed: false`.
   */
  readonly enableDiscoverFeed: boolean;
  /** Whether this provider offers Web Push (§10.3); off, `/api/push/*` is a 404. */
  readonly enableWebPush: boolean;
  /**
   * Whether this provider hosts calls (§9; `CALLS_ENABLED`). Off, it advertises
   * no `capabilities.calls`, refuses `call` channels and answers every call
   * command and route as unsupported (§9.1).
   */
  readonly callsEnabled: boolean;
  /** The `mesh` caps (§9.1), each clamped to the §9.1 maximum. */
  readonly callMesh: { readonly maxParticipants: number; readonly maxVideoTracks: number };
  /** How long a suspended call participation waits for a resume, ms (§9.3, ≤ 30 s). */
  readonly callResumeGraceMs: number;
  /** Largest `call.signal` `data`, bytes of JSON (§9.9; at least 64 KiB). */
  readonly callSignalMaxBytes: number;
  /** How long a direct call rings before it is missed, seconds (§9.1 `ringSeconds`). */
  readonly callRingSeconds: number;
  /** The static ICE servers every `call.joined` carries (`ICE_SERVERS`, §9.4). */
  readonly iceServers: readonly IceServer[];
  /**
   * The TURN server whose credentials are minted per participant (coturn
   * `use-auth-secret`), when `TURN_URLS` and `TURN_SECRET` are both set.
   */
  readonly turn?: {
    readonly urls: readonly string[];
    readonly secret: string;
    readonly ttlSeconds: number;
  };
  /**
   * Insecure-localhost federation transport (dev/self-host/testing). When true,
   * the default federation transport rewrites `https://localhost:<port>` (and
   * `127.0.0.1`/`[::1]`) targets to `http://…` so two providers can federate over
   * loopback without TLS. Production stays https-only (default false).
   */
  readonly federationInsecureLocalhost: boolean;
  /**
   * DNS address-family order applied once at boot via `dns.setDefaultResultOrder`.
   * Default `ipv4first` — see the `DNS_RESULT_ORDER` env doc for why. Affects all
   * outbound `fetch` (web push + federation).
   */
  readonly dnsResultOrder: "ipv4first" | "verbatim" | "ipv6first";
  /**
   * Custom DNS resolver IPs applied at boot via `dns.setServers`. Empty → system
   * resolver. See the `DNS_SERVERS` env doc (fixes hosts with no resolver).
   */
  readonly dnsServers: readonly string[];
  /** Optional forward proxy for outbound Web Push delivery; omitted when unset. */
  readonly pushProxy?: string;
}

/** A loosely-typed environment bag (process.env shape). */
export type Env = Record<string, string | undefined>;

/**
 * Load and validate configuration from an environment bag (defaults to
 * `process.env`). Returns a frozen {@link Config} with all defaults applied.
 *
 * @throws ZodError if a provided value is invalid (e.g. a non-numeric PORT).
 */
export function loadConfig(env: Env = process.env): Config {
  const raw = RawEnvSchema.parse(env);

  const dataDir = raw.DATA_DIR;
  const mediaDir = raw.MEDIA_DIR ?? join(dataDir, "media");
  const dbPath = raw.DB_PATH ?? join(dataDir, "forumall.sqlite");
  const turnUrls = Object.freeze(
    raw.TURN_URLS !== undefined ? (parseTurnUrls(raw.TURN_URLS).urls ?? []) : [],
  );
  const operatorSocketDir = raw.OPERATOR_SOCKET_DIR ?? join(dataDir, "operator");
  const { domain, domainIsDefault } = resolveDomain(raw.DOMAIN, raw.PORT);
  const mediaOrigin =
    raw.MEDIA_ORIGIN !== undefined ? parseMediaOrigin(raw.MEDIA_ORIGIN, domain).origin : undefined;
  // The web build lives next to the server package; resolved relative to the
  // monorepo's `packages/` so it works regardless of CWD.
  const webDir = env.WEB_DIR ?? join(import.meta.dir, "..", "..", "web", "dist");

  return Object.freeze({
    port: raw.PORT,
    domain,
    domainIsDefault,
    ...(mediaOrigin !== undefined ? { mediaOrigin } : {}),
    formerMediaOrigins: Object.freeze([
      ...(parseFormerMediaOrigins(raw.FORMER_MEDIA_ORIGINS, raw.MEDIA_ORIGIN, domain).origins ??
        []),
    ]),
    dataDir,
    operatorSocketDir,
    mediaDir,
    dbPath,
    webDir,
    serveStatic: raw.SERVE_STATIC,
    maxUploadBytes: raw.MAX_UPLOAD_BYTES,
    argon2: Object.freeze({
      memoryKib: raw.ARGON2_MEMORY_KIB,
      iterations: raw.ARGON2_ITERATIONS,
      parallelism: raw.ARGON2_PARALLELISM,
    }),
    bootstrapTtlSeconds: raw.BOOTSTRAP_TTL_SECONDS,
    userKeysCacheSeconds: raw.USER_KEYS_CACHE_SECONDS,
    messageEditWindowSeconds: raw.MESSAGE_EDIT_WINDOW_SECONDS,
    articleEditWindowSeconds: raw.ARTICLE_EDIT_WINDOW_SECONDS ?? null,
    mediaPendingSeconds: raw.MEDIA_PENDING_SECONDS,
    mediaReleaseGraceSeconds: raw.MEDIA_RELEASE_GRACE_SECONDS,
    mediaSweepIntervalSeconds: raw.MEDIA_SWEEP_INTERVAL_SECONDS,
    maxResumeReplay: raw.MAX_RESUME_REPLAY,
    typingTimeoutMs: raw.TYPING_TIMEOUT_MS,
    // Calls need a signal of `CALLS_SIGNAL_MAX_BYTES` to fit one frame (§9.9),
    // plus the envelope.
    wsMaxFrameBytes: raw.CALLS_ENABLED
      ? Math.max(raw.WS_MAX_FRAME_BYTES, raw.CALLS_SIGNAL_MAX_BYTES + SIGNAL_FRAME_OVERHEAD_BYTES)
      : raw.WS_MAX_FRAME_BYTES,
    wsMaxSubscriptions: raw.WS_MAX_SUBSCRIPTIONS,
    wsMaxConnectionsPerActor: raw.WS_MAX_CONNECTIONS_PER_ACTOR,
    adminHandles: parseHandleList(raw.ADMIN_HANDLES),
    trustProxy: raw.TRUST_PROXY,
    rateLimit: Object.freeze({
      enabled: raw.RATE_LIMIT_ENABLED,
      register: Object.freeze({
        max: raw.RATE_LIMIT_REGISTER_MAX,
        windowSeconds: raw.RATE_LIMIT_REGISTER_WINDOW_SECONDS,
      }),
      login: Object.freeze({
        max: raw.RATE_LIMIT_LOGIN_MAX,
        windowSeconds: raw.RATE_LIMIT_LOGIN_WINDOW_SECONDS,
      }),
      deviceKeys: Object.freeze({
        max: raw.RATE_LIMIT_DEVICE_KEYS_MAX,
        windowSeconds: raw.RATE_LIMIT_DEVICE_KEYS_WINDOW_SECONDS,
      }),
      recover: Object.freeze({
        max: raw.RATE_LIMIT_RECOVER_MAX,
        windowSeconds: raw.RATE_LIMIT_RECOVER_WINDOW_SECONDS,
      }),
      callJoin: Object.freeze({
        max: raw.RATE_LIMIT_CALL_JOIN_MAX,
        windowSeconds: raw.RATE_LIMIT_CALL_JOIN_WINDOW_SECONDS,
      }),
      callSignal: Object.freeze({
        max: raw.RATE_LIMIT_CALL_SIGNAL_MAX,
        windowSeconds: raw.RATE_LIMIT_CALL_SIGNAL_WINDOW_SECONDS,
      }),
      callUpdate: Object.freeze({
        max: raw.RATE_LIMIT_CALL_UPDATE_MAX,
        windowSeconds: raw.RATE_LIMIT_CALL_UPDATE_WINDOW_SECONDS,
      }),
      callRing: Object.freeze({
        max: raw.RATE_LIMIT_CALL_RING_MAX,
        windowSeconds: raw.RATE_LIMIT_CALL_RING_WINDOW_SECONDS,
      }),
      callRingPair: Object.freeze({
        max: raw.RATE_LIMIT_CALL_RING_PAIR_MAX,
        windowSeconds: raw.RATE_LIMIT_CALL_RING_PAIR_WINDOW_SECONDS,
      }),
    }),
    federationAllow: parseDomainList(raw.FEDERATION_ALLOW),
    federationDeny: parseDomainList(raw.FEDERATION_DENY),
    enableKnownProviders: raw.ENABLE_KNOWN_PROVIDERS,
    enableDiscoverFeed: raw.ENABLE_DISCOVER_FEED,
    enableWebPush: raw.ENABLE_WEB_PUSH,
    callsEnabled: raw.CALLS_ENABLED,
    callMesh: Object.freeze({
      maxParticipants: Math.min(raw.CALLS_MESH_MAX_PARTICIPANTS, MESH_MAX_PARTICIPANTS),
      maxVideoTracks: Math.min(raw.CALLS_MESH_MAX_VIDEO_TRACKS, MESH_MAX_VIDEO_TRACKS),
    }),
    callResumeGraceMs: Math.min(raw.CALLS_RESUME_GRACE_MS, MAX_CALL_RESUME_GRACE_MS),
    callSignalMaxBytes: raw.CALLS_SIGNAL_MAX_BYTES,
    callRingSeconds: raw.CALLS_RING_SECONDS,
    iceServers: Object.freeze(parseIceServers(raw.ICE_SERVERS).servers ?? []),
    ...(turnUrls.length > 0 && raw.TURN_SECRET !== undefined
      ? {
          turn: Object.freeze({
            urls: turnUrls,
            secret: raw.TURN_SECRET,
            ttlSeconds: raw.TURN_TTL_SECONDS,
          }),
        }
      : {}),
    federationInsecureLocalhost: raw.FEDERATION_INSECURE_LOCALHOST,
    dnsResultOrder: raw.DNS_RESULT_ORDER,
    dnsServers: parseCsv(raw.DNS_SERVERS),
    ...(raw.CONTACT !== undefined ? { contact: raw.CONTACT } : {}),
    ...(raw.PUSH_PROXY !== undefined ? { pushProxy: raw.PUSH_PROXY } : {}),
  });
}
