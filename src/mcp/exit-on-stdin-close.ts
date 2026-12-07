import { Readable } from "stream";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

export function exitOnStdinClose(stdin: Readable, server: Server): void {
  server.onclose = () => process.exit(0);
  const close = (): void => {
    stdin.off("end", close);
    stdin.off("close", close);
    void server.close();
  };
  if (stdin.readableEnded || stdin.destroyed || stdin.closed) {
    close();
    return;
  }
  stdin.once("end", close);
  stdin.once("close", close);
}
