import { collectDefaultMetrics, Counter, Gauge, Histogram } from "prom-client";

collectDefaultMetrics();

export const camerasGauge = new Gauge({
  name: "aieyes_cameras",
  help: "Phones the server has a session for, by whether they are connected. Disconnected sessions are purged after 30 minutes.",
  labelNames: ["state"],
});
export const queuedPictures = new Gauge({
  name: "aieyes_camera_queued_pictures",
  help: "Pictures held in memory until an agent gets them.",
  labelNames: ["camera", "name"],
});
export const cameraConnections = new Counter({
  name: "aieyes_camera_connections_total",
  help: "Times a phone connected, including reconnects.",
});
export const receivedPictures = new Counter({
  name: "aieyes_pictures_received_total",
  help: "Pictures received from phones.",
  labelNames: ["source"],
});
export const purgedPictures = new Counter({
  name: "aieyes_pictures_purged_total",
  help: "Pictures deleted before an agent got them, because the phone was disconnected for 30 minutes.",
});
export const agentsConnected = new Gauge({
  name: "aieyes_agents_connected",
  help: "Agents holding an MCP event stream open. Agents that do not open one are not counted.",
});
export const toolCalls = new Counter({
  name: "aieyes_tool_calls_total",
  help: "MCP tool calls. Aborted means the agent or a proxy closed the connection before the call finished.",
  labelNames: ["tool", "outcome"],
});
export const captureTime = new Histogram({
  name: "aieyes_capture_seconds",
  help: "Time for a phone to take and send a picture after an agent calls take_picture. Failed captures are not included.",
  buckets: [0.1, 0.25, 0.5, 1, 2, 4, 8, 15],
});

// Series have to exist before their first event, or Prometheus does not see it as an increase.
for (const source of ["camera", "agent", "upload"]) receivedPictures.inc({ source }, 0);

/** Counts a tool's calls by outcome. */
export function counted<Args extends unknown[], Result>(tool: string, handler: (...args: Args) => Promise<Result>) {
  for (const outcome of ["success", "error", "aborted"]) toolCalls.inc({ tool, outcome }, 0);
  return async (...args: Args): Promise<Result> => {
    let outcome = "error";
    try {
      const result = await handler(...args);
      outcome = "success";
      return result;
    } finally {
      const { signal } = args.at(-1) as { signal: AbortSignal };
      toolCalls.inc({ tool, outcome: signal.aborted ? "aborted" : outcome });
    }
  };
}
