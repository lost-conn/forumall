// Install the browser Buffer shim BEFORE any module that touches signing
// (@forumall/shared encodes keys/sigs through Node's Buffer).
import "./lib/buffer-polyfill.ts";
import "uno.css";
// Terminal Garden design tokens (CSS variables + .fa-* component classes).
// MUST load after uno.css so the variable layer the UnoCSS tokens resolve to wins.
import "./forumall.css";
import "./message-body.css";
import { apiPath } from "@forumall/shared";
import { render } from "solid-js/web";
import { App } from "./App.tsx";
import { applyAppearance } from "./stores/appearance.ts";
import { callView } from "./stores/call.ts";
import { type ChatMessage, upsertMessage } from "./stores/chat.ts";
import { presence } from "./stores/presence.ts";
import { sessionClient, sessionWs } from "./stores/session.ts";

const root = document.getElementById("root");
if (!root) throw new Error("#root not found");

// Test/debug hook: drive a SIGNED request through the live session client and
// return just the HTTP status. Used by the e2e harness to confirm the server
// honors / revokes the device key (a signed call returns 200 while valid, 401
// after the key is revoked). It exposes no key material — only the active
// client's own signing path, which already lives in this browser.
(
  globalThis as unknown as { __forumall_signedFetch?: (path: string) => Promise<number> }
).__forumall_signedFetch = async (path: string): Promise<number> => {
  const client = sessionClient();
  if (!client) return 0;
  try {
    const res = await client.get(path);
    return res.status;
  } catch (err) {
    if (err && typeof err === "object" && "status" in err) {
      return Number((err as { status: number }).status);
    }
    return -1;
  }
};

// Test/debug hook: inject a message straight into the chat store's timeline for a
// channel. The product CAN compose `message`/`memo`/`article` (the composer plumbs
// `type` through the WS `message.create`), but it cannot compose an UNKNOWN `type`,
// so the e2e suite uses this to fabricate that variant and assert the §2.3
// forward-compat text fallback. It only touches the in-memory render store — no
// network, no key material — mirroring `__forumall_signedFetch` above.
(
  globalThis as unknown as {
    __forumall_injectMessage?: (channelId: string, message: ChatMessage) => void;
  }
).__forumall_injectMessage = (channelId: string, message: ChatMessage): void => {
  upsertMessage(channelId, message);
};

// Test/debug hook: read the live session's DM conversation VIEW for a dmId via a
// SIGNED `GET /api/dms/{dmId}/messages` and return just the message texts. Per
// §7.4 this is the caller's FULL view — what they received (their own inbox) ∪
// what they sent (rows authored by them, held in the counterparty's inbox) — so
// it proves the broadened read, NOT inbox ownership. For the §8.3 "no sender
// copy" invariant use `__forumall_dmConversations` below (conversation rows are
// per-INBOX, so they expose ownership; this endpoint does not). It exposes no key
// material — only the active client's own signed read path (mirrors the hooks
// above).
(
  globalThis as unknown as { __forumall_dmInbox?: (dmId: string) => Promise<string[]> }
).__forumall_dmInbox = async (dmId: string): Promise<string[]> => {
  const client = sessionClient();
  if (!client) return [];
  try {
    const res = await client.get<{ items: { content?: { text?: string } }[] }>(
      `${apiPath`/api/dms/${dmId}/messages`}?direction=forward`,
    );
    return (res.data.items ?? []).map((m) => m.content?.text ?? "");
  } catch (err) {
    // A 404 (no inbox conversation row for this caller) → empty inbox.
    if (
      err &&
      typeof err === "object" &&
      "status" in err &&
      (err as { status: number }).status === 404
    ) {
      return [];
    }
    throw err;
  }
};

// Test/debug hook: read the live session's OWN DM conversation rows via a SIGNED
// `GET /api/me/dms`, returning `{dmId, lastMessageText}` per row. A row exists for
// every conversation with a message in the caller's inbox OR a conversation
// pointer (OFSCP §7.4), so a user who has only SENT in a conversation can have one;
// `lastMessage` is the newer of the inbox's newest message and the pointer's cached
// sent message. Signed read path only, no key material (mirrors the hooks above).
(
  globalThis as unknown as {
    __forumall_dmConversations?: () => Promise<{ dmId: string; lastMessageText: string }[]>;
  }
).__forumall_dmConversations = async (): Promise<{ dmId: string; lastMessageText: string }[]> => {
  const client = sessionClient();
  if (!client) return [];
  const res = await client.get<{
    items: { id: string; lastMessage?: { content?: { text?: string } } }[];
  }>("/api/me/dms");
  return (res.data.items ?? []).map((c) => ({
    dmId: c.id,
    lastMessageText: c.lastMessage?.content?.text ?? "",
  }));
};

// Test/debug hook: drive a SIGNED cross-provider request through a per-host
// client built from the live session's HOME identity (actor + device key), with
// `authority` = the target host. This is the exact §4.4.2 shape a peer verifies
// after resolving the home key via §4.6 — it exposes no key material beyond the
// session's own signing path. The two-provider federation e2e uses it to drive
// the browser-level cross-provider join (`POST /api/groups/{g}/channels/{c}/join`
// on the peer) — the one cross-provider action the UI has no input for — and to
// follow a remote channel by its canonical URI (which then flows through the REAL
// feed controller). Mirrors `__forumall_signedFetch` above.
(
  globalThis as unknown as {
    __forumall_federation?: (
      host: string,
      method: string,
      path: string,
      body?: unknown,
    ) => Promise<{ status: number; body: unknown }>;
  }
).__forumall_federation = async (host, method, path, body) => {
  const { clientForHost } = await import("./lib/federation.ts");
  const { keyStore } = await import("./lib/key-store.ts");
  const { session } = await import("./stores/session.ts");
  const { canonicalAuthority } = await import("@forumall/shared");
  const actor = session.actor;
  const keyId = session.keyId;
  const home = session.host;
  if (!actor || !keyId || !home) return { status: 0, body: undefined };
  const privateKey = await keyStore.getKey(keyId);
  if (!privateKey) return { status: 0, body: undefined };
  // A same-host call still routes through the home transport (authority == home).
  const target = canonicalAuthority(host) === canonicalAuthority(home) ? home : host;
  const client = clientForHost(target, { actor, keyId, privateKey });
  try {
    const res = await client.request(method, path, body);
    return { status: res.status, body: res.data };
  } catch (err) {
    if (err && typeof err === "object" && "status" in err) {
      return {
        status: Number((err as { status: number }).status),
        body: (err as { body?: unknown }).body,
      };
    }
    return { status: -1, body: String(err) };
  }
};

// Test/debug hook: snapshot the live presence store + WS connection state. The
// e2e presence suite uses this to read a subject's observed availability directly
// (independent of which screen renders a dot) and to assert the WS is connected.
(
  globalThis as unknown as {
    __forumall_presence?: () => {
      connection: string | undefined;
      self: { availability: string; status?: string };
      byActor: Record<string, { availability: string; status?: string; lastSeen?: string }>;
    };
  }
).__forumall_presence = () => ({
  connection: sessionWs()?.state,
  self: { ...presence.self },
  byActor: JSON.parse(JSON.stringify(presence.byActor)),
});

// Test/debug hook: snapshot the call this tab holds (§9) — its phase, session,
// participants, each peer connection's `connectionState` and the received
// tracks. The calls e2e suite reads it to assert media really connects; it
// exposes nothing the call UI does not already show, and no key material.
(
  globalThis as unknown as {
    __forumall_call?: () => {
      phase: string;
      callId: string | null;
      session: string | null;
      participants: string[];
      connections: Record<string, string>;
      remote: { session: string; source: string; kind: string; readyState: string }[];
    };
  }
).__forumall_call = () => {
  const view = callView();
  return {
    phase: view.phase,
    callId: view.call?.id ?? null,
    session: view.session,
    participants: view.call?.participants.map((p) => p.session) ?? [],
    connections: { ...view.connections },
    remote: view.remote.map((r) => ({
      session: r.session,
      source: r.source,
      kind: r.track.kind,
      readyState: r.track.readyState,
    })),
  };
};

// Reflect the persisted theme/density/accent onto <html> before first paint.
applyAppearance();

render(() => <App />, root);

// Register the PWA service worker (production builds only — never under the Vite
// dev server, where it would fight HMR). Failures are non-fatal.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  });
}
