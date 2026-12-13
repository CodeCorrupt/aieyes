import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";

const PORT = Number(process.env.AIEYES_HTTP_PORT ?? 8080);
const CAPTURE_TIMEOUT_MS = 15_000;
const INDEX_HTML = readFileSync(new URL("public/index.html", import.meta.url));

type Camera = { id: string; name: string; ws: WebSocket };

const cameras = new Map<string, Camera>();
const pending = new Map<string, (jpegBase64: string) => void>();

function capture(camera: Camera): Promise<string> {
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error("Camera did not respond in time"));
    }, CAPTURE_TIMEOUT_MS);
    pending.set(requestId, (data) => {
      clearTimeout(timer);
      pending.delete(requestId);
      resolve(data);
    });
    camera.ws.send(JSON.stringify({ type: "capture", requestId }));
  });
}

function buildMcpServer(): McpServer {
  const mcp = new McpServer({ name: "aieyes", version: "1.0.0" });

  mcp.registerTool(
    "list_cameras",
    { description: "List phone cameras that are currently connected and ready to take pictures." },
    async () => ({
      content: [{ type: "text", text: JSON.stringify([...cameras.values()].map(({ id, name }) => ({ id, name }))) }],
    }),
  );

  mcp.registerTool(
    "take_picture",
    {
      description: "Take a picture with a connected phone camera and return the image.",
      inputSchema: {
        camera_id: z.string().optional().describe("Camera id from list_cameras. Defaults to the most recently connected camera."),
      },
    },
    async ({ camera_id }) => {
      const camera = camera_id ? cameras.get(camera_id) : [...cameras.values()].at(-1);
      if (!camera) return { isError: true, content: [{ type: "text", text: "No camera is connected." }] };
      try {
        return { content: [{ type: "image", data: await capture(camera), mimeType: "image/jpeg" }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text", text: (e as Error).message }] };
      }
    },
  );

  return mcp;
}

const server = createServer(async (req, res) => {
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html" }).end(INDEX_HTML);
  } else if (req.url === "/mcp") {
    // Stateless: a fresh server and transport per request.
    const mcp = buildMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => mcp.close());
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  } else {
    res.writeHead(404).end();
  }
});

new WebSocketServer({ server, path: "/ws" }).on("connection", (ws) => {
  const camera: Camera = { id: randomUUID().slice(0, 8), name: "Camera", ws };

  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === "register") {
      camera.name = String(msg.name);
      cameras.set(camera.id, camera);
      console.log(`camera connected: ${camera.name} (${camera.id})`);
    } else if (msg.type === "picture") {
      pending.get(msg.requestId)?.(msg.data);
    } else if (msg.type === "ping") {
      // Reply so proxies see traffic in both directions.
      ws.send(JSON.stringify({ type: "pong" }));
    }
  });

  ws.on("close", () => {
    if (cameras.delete(camera.id)) console.log(`camera disconnected: ${camera.name} (${camera.id})`);
  });
});

server.listen(PORT, () => console.log(`aieyes listening on port ${PORT}`));
