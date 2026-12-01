import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { sdkUserAgent } from "../user-agent.js";
import { ratelTraceExporter } from "./processor.js";

let close: (() => void) | undefined;
afterEach(() => close?.());

it("the trace exporter puts the SDK product token in front of the OTel exporter's own", async () => {
  const received: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    received.push(req.headers);
    req.resume();
    req.on("end", () => res.end());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  close = () => server.close();
  const { port } = server.address() as AddressInfo;

  const exporter = ratelTraceExporter({
    endpoint: `http://127.0.0.1:${port}/api/v1/traces`,
    apiKey: "rtl_test",
  });
  await new Promise<void>((resolve) => exporter.export([], () => resolve()));
  await exporter.shutdown();

  expect(received).toHaveLength(1);
  expect(received[0]["user-agent"]).toMatch(
    new RegExp(`^${sdkUserAgent().replace(/[.]/g, "\\.")} OTel-OTLP-Exporter-JavaScript/`),
  );
});
