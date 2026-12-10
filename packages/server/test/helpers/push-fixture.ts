/** Setup for tests that call the push sender directly, without a running provider. */
import { deriveDmId, generateKeyPair } from "@forumall/shared";

import type { Config } from "../../src/config.ts";
import type { Db } from "../../src/db/index.ts";
import { registerDeviceKey } from "../../src/provider/device-keys.ts";
import { storeDmMessage } from "../../src/provider/dms.ts";
import type { PushDeps } from "../../src/provider/push-send.ts";
import type { PushSource } from "../../src/provider/push-source.ts";

/** The sender's dependencies, with no live connection to anyone. */
export function offlineDeps(db: Db, config: Config): PushDeps {
  return { db, config, hub: { liveConnectionCount: () => 0 } };
}

/** Store a DM in the local user `owner`'s inbox: something to push to them. */
export function storeDmSource(
  db: Db,
  config: Config,
  owner: string,
): Extract<PushSource, { kind: "dm" }> {
  const author = "carol@sender.test";
  const dmId = deriveDmId(author, `${owner}@${config.domain}`);
  const content = { mime: "text/plain", text: "hello" };
  const { message } = storeDmMessage(db, config, { owner, dmId, author, content });
  return { kind: "dm", dmId, messageId: message.id };
}

/** Insert the account `handle` with one device key: who can own a subscription. */
export function insertRegistrant(db: Db, handle: string): { handle: string; keyId: string } {
  db.sqlite.prepare("INSERT INTO users (handle, created_at) VALUES (?, ?)").run(handle, Date.now());
  const { publicKey } = generateKeyPair();
  const { keyId } = registerDeviceKey(db, { handle, publicKey, deviceName: "dev" });
  return { handle, keyId };
}
