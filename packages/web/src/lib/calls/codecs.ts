/**
 * Codec preferences (§9.4 *Codecs*): a client MUST offer Opus, MUST support
 * VP8 and SHOULD support H.264 constrained baseline. Browsers already do all
 * three; this only moves them to the front where `setCodecPreferences`
 * exists, and removes nothing (RTX, RED, FEC and other codecs keep their
 * relative order behind), so it cannot make a negotiation fail.
 */

/** The fields of `RTCRtpCodec` this module reads. */
export interface CodecLike {
  mimeType: string;
  sdpFmtpLine?: string;
}

function isConstrainedBaselineH264(codec: CodecLike): boolean {
  if (codec.mimeType.toLowerCase() !== "video/h264") return false;
  const fmtp = (codec.sdpFmtpLine ?? "").toLowerCase();
  const profile = /profile-level-id=([0-9a-f]{6})/.exec(fmtp)?.[1];
  // 42e0xx = constrained baseline (RFC 6184); packetization-mode=1 is what every browser pairs.
  return profile?.startsWith("42e0") === true && /packetization-mode=1/.test(fmtp);
}

/** Rank: lower comes first. Codecs of equal rank keep their order (stable sort). */
function rank(kind: "audio" | "video", codec: CodecLike): number {
  const mime = codec.mimeType.toLowerCase();
  if (kind === "audio") return mime === "audio/opus" ? 0 : 1;
  if (mime === "video/vp8") return 0;
  if (isConstrainedBaselineH264(codec)) return 1;
  if (mime === "video/h264") return 2;
  return 3;
}

/** The codecs reordered by preference; the same set, nothing dropped. */
export function preferCodecs<T extends CodecLike>(
  kind: "audio" | "video",
  codecs: readonly T[],
): T[] {
  return codecs
    .map((codec, index) => ({ codec, index, r: rank(kind, codec) }))
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .map((entry) => entry.codec);
}

/** The receiver capabilities of the running browser, or `null` where unsupported. */
export function browserCodecs(kind: "audio" | "video"): RTCRtpCodec[] | null {
  try {
    const receiver = (globalThis as { RTCRtpReceiver?: typeof RTCRtpReceiver }).RTCRtpReceiver;
    return receiver?.getCapabilities?.(kind)?.codecs ?? null;
  } catch {
    return null;
  }
}

/**
 * Apply the preference to a transceiver where the browser supports it. Any
 * failure leaves the browser's defaults, which already satisfy §9.4.
 */
export function applyCodecPreferences(
  transceiver: Pick<RTCRtpTransceiver, "setCodecPreferences"> | undefined,
  kind: "audio" | "video",
  capabilities: (kind: "audio" | "video") => RTCRtpCodec[] | null = browserCodecs,
): void {
  if (!transceiver || typeof transceiver.setCodecPreferences !== "function") return;
  const codecs = capabilities(kind);
  if (!codecs || codecs.length === 0) return;
  try {
    transceiver.setCodecPreferences(preferCodecs(kind, codecs));
  } catch {
    // Keep the defaults.
  }
}
