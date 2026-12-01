/**
 * One HTTP/1.1 request over a raw TCP socket, for what `fetch` will not send,
 * such as a `GET` with a body or a `Content-Length` longer than what follows.
 */
import { connect } from "node:net";

/**
 * Send `requestLine` (method and target) with `headers` and `body` byte for byte
 * to the server at `base`; a header with several values is sent as that many
 * fields. Resolves with the response's status.
 */
export function rawHttp(
  base: string,
  requestLine: string,
  headers: Readonly<Record<string, string | readonly string[]>>,
  body: string,
): Promise<number> {
  const { hostname, port, host } = new URL(base);
  const fields = Object.entries({ Host: host, Connection: "close", ...headers });
  const lines = fields.flatMap(([name, value]) => [value].flat().map((v) => `${name}: ${v}`));
  const head = [`${requestLine} HTTP/1.1`, ...lines];
  return new Promise((resolve, reject) => {
    let received = "";
    const socket = connect(Number(port), hostname, () => {
      socket.write(`${head.join("\r\n")}\r\n\r\n${body}`);
    });
    socket.on("data", (chunk) => {
      received += chunk.toString("latin1");
      const status = /^HTTP\/1\.1 (\d{3}) [^\n]*\n/.exec(received)?.[1];
      if (status === undefined) return;
      resolve(Number(status));
      socket.destroy();
    });
    socket.on("error", reject);
    socket.on("close", () => reject(new Error(`no status line in: ${received}`)));
    socket.setTimeout(10_000, () => socket.destroy());
  });
}
