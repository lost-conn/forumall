/** Requests written to a raw socket: `fetch` always sends a good `Host`. */
import { connect } from "node:net";

import type { Booted } from "./provider-harness.ts";

/** A response, as read off the socket. */
export interface RawResponse {
  status: number;
  text: string;
}

/**
 * What `p` answers to the request `head` (written as given, then ended, a byte
 * per character) with `body`. With `until`, the answer is read until it has that,
 * or the server closes.
 */
export function raw(
  p: Pick<Booted, "server">,
  head: string,
  { body = "", until }: { body?: string; until?: string } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    let text = "";
    const end = until === undefined ? "\r\nconnection: close" : "";
    const socket = connect(Number(p.server.port), "127.0.0.1", () => {
      socket.write(`${head}${end}\r\n\r\n${body}`, "latin1");
    });
    socket.on("data", (chunk) => {
      text += chunk.toString("latin1");
      if (until !== undefined && text.includes(until)) socket.destroy();
    });
    socket.on("error", reject);
    socket.on("close", () => resolve({ status: Number(text.split(" ")[1]), text }));
  });
}
