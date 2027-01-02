import { expect, test } from "bun:test";
import { Page } from "./cdp";

for (const step of ["PUT /json/new", "WebSocket handshake"]) {
  test(`Page.open names a stalled Chrome ${step}`, async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        if (step === "WebSocket handshake" && req.method === "PUT") {
          return Response.json({ webSocketDebuggerUrl: `ws://${req.headers.get("host")}/tab` });
        }
        return new Promise<Response>(() => {});
      },
    });
    try {
      await expect(Page.open({ port: server.port! }, 250)).rejects.toThrow(`Chrome ${step} timed out`);
    } finally {
      server.stop(true);
    }
  }, 2500);
}
