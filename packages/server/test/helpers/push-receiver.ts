/**
 * The browser's side of Web Push: a subscription key pair, and decryption of
 * an `aes128gcm` push message to it (RFC 8291 §3.4, RFC 8188).
 */
import { p256 } from "@noble/curves/p256";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha256";

import { b64urlEncode } from "../../src/lib/web-push.ts";

const te = new TextEncoder();
const SALT_LENGTH = 16;
/** Where the server's public key starts: after salt, record size and key length. */
const KEY_START = SALT_LENGTH + 4 + 1;

export interface PushReceiver {
  /** The subscription keys registered with the provider. */
  readonly keys: { readonly p256dh: string; readonly auth: string };
  /** The JSON payload of an encrypted push message. */
  decrypt(message: Uint8Array<ArrayBuffer>): Promise<unknown>;
}

export function createPushReceiver(): PushReceiver {
  const privateKey = p256.utils.randomPrivateKey();
  const publicKey = p256.getPublicKey(privateKey, false);
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    keys: { p256dh: b64urlEncode(publicKey), auth: b64urlEncode(auth) },
    async decrypt(message) {
      const salt = message.slice(0, SALT_LENGTH);
      const keyLength = new DataView(message.buffer, message.byteOffset).getUint8(KEY_START - 1);
      const serverKey = message.slice(KEY_START, KEY_START + keyLength);
      const secret = p256.getSharedSecret(privateKey, serverKey).slice(1);
      const info = new Uint8Array([...te.encode("WebPush: info\0"), ...publicKey, ...serverKey]);
      const prk = hkdf(sha256, secret, auth, info, 32);
      const cek = hkdf(sha256, prk, salt, te.encode("Content-Encoding: aes128gcm\0"), 16);
      const iv = hkdf(sha256, prk, salt, te.encode("Content-Encoding: nonce\0"), 12);
      const key = await crypto.subtle.importKey("raw", new Uint8Array(cek), "AES-GCM", false, [
        "decrypt",
      ]);
      const record = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: new Uint8Array(iv) },
        key,
        message.slice(KEY_START + keyLength),
      );
      // A single record is the payload and its 0x02 delimiter.
      const payload = new Uint8Array(record).subarray(0, -1);
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
    },
  };
}
