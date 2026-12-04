import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { RatelOtelIntegration } from "@ratel-ai/vercel-ai-sdk/otel";
import { registerTelemetry } from "ai";
import { otlpEndpoint } from "./otlp.js";

const endpoint = otlpEndpoint(process.env);
const apiKey = process.env.RATEL_API_KEY;

const provider = new NodeTracerProvider({
  resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: "support-demo" }),
  spanProcessors: endpoint
    ? [
        new BatchSpanProcessor(
          new OTLPTraceExporter({
            url: endpoint,
            headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
          }),
        ),
      ]
    : [],
});
// The W3C propagator reads the `traceparent` of each run: the agent's spans join the run's trace.
provider.register({ propagator: new W3CTraceContextPropagator() });
// The AI SDK's gen_ai.* spans (agent, model calls, tool calls), with Ratel's attributes.
registerTelemetry(new RatelOtelIntegration());

export function flush(): Promise<void> {
  return provider.forceFlush();
}
