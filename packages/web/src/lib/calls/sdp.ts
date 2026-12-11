/**
 * The little SDP reading the call engine needs (RFC 8866 / RFC 3264), pure.
 *
 * - {@link sessIdOf}: the `sess-id` on the `o=` line, which tells an initial
 *   offer (a new peer connection) from a renegotiation (§9.3 *Initial offers*;
 *   JSEP keeps it for the life of a peer connection, RFC 9429 §5.2.2/§5.3.2).
 * - {@link mediaSections}: each `m=` section's `mid`, kind and direction, used
 *   to label the sections a description sends on (§9.4 `tracks`) and to read
 *   which sections the remote side sends on.
 */

export type MediaDirection = "sendrecv" | "sendonly" | "recvonly" | "inactive";

export interface MediaSection {
  /** The section's `a=mid`, or `null` when it has none. */
  mid: string | null;
  /** The media type on the `m=` line (`audio`, `video`, `application`, …). */
  kind: string;
  /** The direction attribute; `sendrecv` when absent (RFC 3264 §5.1), `inactive` when the port is 0. */
  direction: MediaDirection;
  /** The section's `a=ice-ufrag`, falling back to the session-level one. */
  iceUfrag: string | null;
}

function lines(sdp: string): string[] {
  return sdp.split(/\r?\n/);
}

/**
 * The `sess-id` of an SDP (`o=<username> <sess-id> <sess-version> <nettype>
 * <addrtype> <address>`), or `null` when the description has no well-formed
 * origin line. Only the first `o=` line counts (there is exactly one).
 */
export function sessIdOf(sdp: string): string | null {
  for (const line of lines(sdp)) {
    if (!line.startsWith("o=")) continue;
    const fields = line.slice(2).trim().split(/\s+/);
    if (fields.length < 6) return null;
    // RFC 8866 makes it numeric; any token is compared as-is, so be lenient.
    return fields[1] || null;
  }
  return null;
}

const DIRECTIONS = new Set<string>(["sendrecv", "sendonly", "recvonly", "inactive"]);

/** Every `m=` section of an SDP, in order. */
export function mediaSections(sdp: string): MediaSection[] {
  const sections: MediaSection[] = [];
  let sessionUfrag: string | null = null;
  let sessionDirection: MediaDirection | null = null;
  let current: (MediaSection & { explicitDirection: boolean; portZero: boolean }) | null = null;
  const finish = () => {
    if (!current) return;
    const { explicitDirection, portZero, ...section } = current;
    if (!explicitDirection && sessionDirection) section.direction = sessionDirection;
    if (portZero) section.direction = "inactive";
    if (section.iceUfrag === null) section.iceUfrag = sessionUfrag;
    sections.push(section);
  };
  for (const raw of lines(sdp)) {
    const line = raw.trim();
    if (line.startsWith("m=")) {
      finish();
      const fields = line.slice(2).split(/\s+/);
      current = {
        mid: null,
        kind: fields[0] ?? "",
        direction: "sendrecv",
        iceUfrag: null,
        explicitDirection: false,
        portZero: fields[1] === "0",
      };
      continue;
    }
    if (!line.startsWith("a=")) continue;
    const attr = line.slice(2);
    const colon = attr.indexOf(":");
    const name = colon === -1 ? attr : attr.slice(0, colon);
    const value = colon === -1 ? "" : attr.slice(colon + 1);
    if (current) {
      if (name === "mid") current.mid = value;
      else if (name === "ice-ufrag") current.iceUfrag = value;
      else if (DIRECTIONS.has(name)) {
        current.direction = name as MediaDirection;
        current.explicitDirection = true;
      }
    } else if (name === "ice-ufrag") sessionUfrag = value;
    else if (DIRECTIONS.has(name)) sessionDirection = name as MediaDirection;
  }
  finish();
  return sections;
}

/** Whether a direction, from the describing side's point of view, sends media. */
export function directionSends(direction: MediaDirection): boolean {
  return direction === "sendrecv" || direction === "sendonly";
}
