import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { register } from "prom-client";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import * as metrics from "./metrics.ts";

const PORT = Number(process.env.AIEYES_HTTP_PORT ?? 8080);
const CAPTURE_TIMEOUT_MS = 15_000;
const SEEN_VISIBLE_MS = 60_000;
const PURGE_AFTER_MS = 30 * 60_000;
// The page pings every 30 seconds, but browsers slow timers to one a minute in background tabs.
const SOCKET_IDLE_MS = 90_000;
// Below the 60 second default timeout of both MCP clients and nginx.
const MAX_WAIT_SECONDS = 50;
const REPLACED_CODE = 4000;
const INDEX_SOURCE = readFileSync(new URL("public/index.html", import.meta.url), "utf8");
// Lets an open page notice that the server now has a different page, and reload.
const PAGE_VERSION = createHash("sha256").update(INDEX_SOURCE).digest("hex");
const INDEX_HTML = INDEX_SOURCE.replace("__PAGE_VERSION__", PAGE_VERSION);
// Files that let phones add the page to the home screen.
const APP_FILES = new Map(
  ["manifest.webmanifest", "icon-180.png", "icon-192.png", "icon-512.png"].map((name) => [
    `/${name}`,
    {
      type: name.endsWith(".png") ? "image/png" : "application/manifest+json",
      body: readFileSync(new URL(`public/${name}`, import.meta.url)),
    },
  ]),
);

type Picture = { id: string; data: string; addedAt: Date; origin: string };
type Camera = {
  id: string;
  name: string;
  ws?: WebSocket;
  purgeTimer?: NodeJS.Timeout;
  request?: { text: string; answerIds: Set<string> };
  message?: { text: string; done: boolean };
  handsFree: boolean;
  // Images the user has chosen to upload that have not arrived yet.
  uploading: number;
  queue: Picture[];
  // Pictures the agent has taken off the queue that the page still shows.
  seenIds: string[];
  receivedIds: Set<string>;
  arrivals: EventEmitter;
};

// Ordered by connection time, most recent last.
const cameras = new Map<string, Camera>();

function updateCameraMetrics() {
  const connected = [...cameras.values()].filter((camera) => camera.ws).length;
  metrics.camerasGauge.set({ state: "connected" }, connected);
  metrics.camerasGauge.set({ state: "disconnected" }, cameras.size - connected);
  // Drops the series of purged cameras.
  metrics.queuedPictures.reset();
  for (const { id, name, queue } of cameras.values()) metrics.queuedPictures.set({ camera: id, name }, queue.length);
}

function sendState(camera: Camera) {
  const { message } = camera;
  const request = camera.request && { text: camera.request.text, answered: camera.request.answerIds.size > 0 };
  const pictures = [
    ...camera.seenIds.map((id) => ({ id, seen: true })),
    ...camera.queue.map(({ id }) => ({ id, seen: false })),
  ];
  camera.ws?.send(JSON.stringify({ type: "state", pageVersion: PAGE_VERSION, request, message, pictures }));
}

function findCamera(id?: string): Camera {
  const all = [...cameras.values()];
  const camera = id ? cameras.get(id) : (all.findLast((c) => c.ws) ?? all.at(-1));
  if (!camera) throw new Error(id ? `No camera with id ${id}.` : "No camera is connected. Ask the user to open the aieyes page on their phone.");
  return camera;
}

function setUploading(camera: Camera, count: number) {
  camera.uploading = count;
  camera.arrivals.emit("uploading");
}

function text(value: string) {
  return { type: "text" as const, text: value };
}

function deliveryNote(camera: Camera) {
  return camera.ws ? "Shown to the user." : "The user is disconnected. They will see this if they reconnect.";
}

const cameraId = z
  .string()
  .optional()
  .describe("Camera id from list_cameras. Defaults to the most recently connected camera.");

function buildMcpServer(): McpServer {
  const mcp = new McpServer({ name: "aieyes", version: "1.0.0" });

  mcp.registerTool(
    "list_cameras",
    { description: "List the users' phone cameras, whether each is connected, whether hands-free is on so you can use take_picture, and how many pictures are queued for you." },
    metrics.counted("list_cameras", async () => ({
      content: [
        text(
          JSON.stringify(
            [...cameras.values()].map(({ id, name, ws, handsFree, queue }) => ({
              id,
              name,
              connected: !!ws,
              hands_free: handsFree,
              queued: queue.length,
            })),
          ),
        ),
      ],
    })),
  );

  mcp.registerTool(
    "request_picture",
    {
      description:
        "Ask the user to take a picture. The user takes it themselves, so say what to photograph and how. Also use this to ask for a retake or another picture. Replaces any earlier request and returns immediately; call get_pictures to receive the result.",
      inputSchema: {
        instructions: z.string().describe("What to photograph, in one or two short sentences shown above the viewfinder."),
        camera_id: cameraId,
      },
    },
    metrics.counted("request_picture", async ({ instructions, camera_id }) => {
      const camera = findCamera(camera_id);
      camera.request = { text: instructions, answerIds: new Set() };
      if (camera.message?.done) camera.message = undefined;
      sendState(camera);
      return { content: [text(`${deliveryNote(camera)} Pictures already queued: ${camera.queue.length}.`)] };
    }),
  );

  mcp.registerTool(
    "take_picture",
    {
      description:
        "Take a picture yourself with the user's phone, of whatever it is pointing at. Only works while the user has hands-free turned on; otherwise use request_picture. The picture is added to the queue, so call get_pictures to see it.",
      inputSchema: { camera_id: cameraId },
    },
    metrics.counted("take_picture", async ({ camera_id }, { signal }) => {
      const camera = findCamera(camera_id);
      if (!camera.ws) throw new Error("The user is disconnected.");
      if (!camera.handsFree) throw new Error("Hands-free is off. Use request_picture, or ask the user to turn it on.");
      const id = randomUUID();
      const arrival = once(camera.arrivals, id, { signal: AbortSignal.any([signal, AbortSignal.timeout(CAPTURE_TIMEOUT_MS)]) });
      const stopTimer = metrics.captureTime.startTimer();
      camera.ws.send(JSON.stringify({ type: "capture", id }));
      await arrival.catch(() => {
        throw new Error("The phone did not respond in time.");
      });
      stopTimer();
      return { content: [text("Picture taken and queued. Call get_pictures to see it.")] };
    }),
  );

  mcp.registerTool(
    "get_pictures",
    {
      description:
        "Take all queued pictures off the queue and return them, oldest first. The user can take pictures or upload existing images at any time, with or without a request, and can delete them until you have taken them. Set wait_seconds to wait for one if the queue is empty, and call again if none arrives. If the user is uploading several images, this waits for all of them. After reviewing, use request_picture to ask for more or send_message to give feedback or say you are done.",
      inputSchema: {
        wait_seconds: z
          .number()
          .min(0)
          .max(MAX_WAIT_SECONDS)
          .default(0)
          .describe("How long to wait for a picture if none is queued."),
        camera_id: cameraId,
      },
    },
    metrics.counted("get_pictures", async ({ wait_seconds, camera_id }, { signal }) => {
      const camera = findCamera(camera_id);
      const batchTimeout = AbortSignal.timeout(MAX_WAIT_SECONDS * 1000);
      if (!camera.queue.length && !camera.uploading && wait_seconds) {
        const timeout = AbortSignal.timeout(wait_seconds * 1000);
        await once(camera.arrivals, "picture", { signal: AbortSignal.any([signal, timeout]) }).catch(() => {});
      }
      // Images chosen together arrive one by one, so wait for the rest of them.
      const batchSignal = AbortSignal.any([signal, batchTimeout]);
      while (camera.uploading && !batchSignal.aborted) {
        await once(camera.arrivals, "uploading", { signal: batchSignal }).catch(() => {});
      }
      // The agent is gone, so leave the pictures for its next call.
      if (signal.aborted) return { content: [] };

      const pictures = camera.queue.splice(0);
      if (!pictures.length) {
        return { content: [text(`No pictures queued. The user is ${camera.ws ? "connected" : "disconnected"}.`)] };
      }
      const ids = pictures.map(({ id }) => id);
      camera.seenIds.push(...ids);
      sendState(camera);
      setTimeout(() => {
        camera.seenIds = camera.seenIds.filter((id) => !ids.includes(id));
        sendState(camera);
      }, SEEN_VISIBLE_MS);
      return {
        content: pictures.flatMap(({ data, addedAt, origin }, i) => [
          text(`Picture ${i + 1} of ${pictures.length}, added ${addedAt.toISOString()}, ${origin}`),
          { type: "image" as const, data, mimeType: "image/jpeg" },
        ]),
      };
    }),
  );

  mcp.registerTool(
    "send_message",
    {
      description:
        "Show the user a message, such as feedback on a picture. It stays next to any open request until your next message or the user's next picture. Set done when you have every picture you need; this also clears the open request.",
      inputSchema: {
        message: z.string().describe("Short plain text to show the user."),
        done: z.boolean().default(false).describe("True if you need no more pictures."),
        camera_id: cameraId,
      },
    },
    metrics.counted("send_message", async ({ message, done, camera_id }) => {
      const camera = findCamera(camera_id);
      if (done) camera.request = undefined;
      camera.message = { text: message, done };
      sendState(camera);
      return { content: [text(deliveryNote(camera))] };
    }),
  );

  return mcp;
}

const server = createServer(async (req, res) => {
  const appFile = APP_FILES.get(req.url ?? "");
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(INDEX_HTML);
  } else if (appFile) {
    res.writeHead(200, { "content-type": appFile.type }).end(appFile.body);
  } else if (req.url === "/mcp") {
    // Stateless: a fresh server and transport per request.
    const mcp = buildMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    // Agents keep one GET stream open for as long as they are connected.
    const isStream = req.method === "GET" && !!req.headers.accept?.includes("text/event-stream");
    if (isStream) metrics.agentsConnected.inc();
    res.on("close", () => {
      if (isStream) metrics.agentsConnected.dec();
      mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  } else if (req.url === "/metrics") {
    updateCameraMetrics();
    res.writeHead(200, { "content-type": register.contentType }).end(await register.metrics());
  } else {
    res.writeHead(404).end();
  }
});

function connectCamera(id: string, name: string, ws: WebSocket): Camera {
  const camera = cameras.get(id) ?? { id, name, handsFree: false, uploading: 0, queue: [], seenIds: [], receivedIds: new Set(), arrivals: new EventEmitter() };
  clearTimeout(camera.purgeTimer);
  camera.ws?.close(REPLACED_CODE);
  setUploading(camera, 0);
  camera.ws = ws;
  cameras.delete(id);
  cameras.set(id, camera);
  metrics.cameraConnections.inc();
  console.log(`camera connected: ${name} (${id})`);
  return camera;
}

new WebSocketServer({ server, path: "/ws" }).on("connection", (ws) => {
  let camera: Camera | undefined;
  // A phone that loses signal never closes its socket, which would keep its queue forever.
  const idleTimer = setTimeout(() => ws.terminate(), SOCKET_IDLE_MS);

  ws.on("message", (raw) => {
    idleTimer.refresh();
    const msg = JSON.parse(raw.toString());
    if (msg.type === "register") {
      camera = connectCamera(String(msg.id), String(msg.name), ws);
      camera.handsFree = msg.handsFree === true;
      sendState(camera);
    } else if (msg.type === "hands_free" && camera) {
      camera.handsFree = msg.on === true;
    } else if (msg.type === "uploading" && camera) {
      setUploading(camera, Number(msg.count));
    } else if (msg.type === "picture" && camera) {
      // The page can resend a picture whose confirmation it missed.
      const id = String(msg.id);
      if (!camera.receivedIds.has(id)) {
        camera.receivedIds.add(id);
        let origin = "taken by you with take_picture";
        if (msg.source !== "agent") {
          origin = msg.source === "upload" ? "uploaded by the user from their device, " : "taken by the user, ";
          origin += msg.request ? `while this request was shown: ${msg.request}` : "without a request";
          camera.request?.answerIds.add(id);
          camera.message = undefined;
        }
        camera.queue.push({ id, data: msg.data, addedAt: new Date(msg.addedAt), origin });
        metrics.receivedPictures.inc({ source: msg.source === "agent" || msg.source === "upload" ? msg.source : "camera" });
        camera.arrivals.emit("picture");
        camera.arrivals.emit(id);
      }
      if (!camera.queue.some((picture) => picture.id === id)) ws.send(JSON.stringify({ type: "already_seen", id }));
      sendState(camera);
    } else if (msg.type === "delete" && camera) {
      const id = String(msg.id);
      const index = camera.queue.findIndex((picture) => picture.id === id);
      if (index !== -1) {
        camera.queue.splice(index, 1);
        camera.request?.answerIds.delete(id);
      }
      sendState(camera);
    } else if (msg.type === "ping") {
      // Reply so proxies see traffic in both directions.
      ws.send(JSON.stringify({ type: "pong" }));
    }
  });

  ws.on("close", () => {
    clearTimeout(idleTimer);
    if (!camera || camera.ws !== ws) return;
    const { id, name, queue } = camera;
    camera.ws = undefined;
    setUploading(camera, 0);
    camera.purgeTimer = setTimeout(() => {
      cameras.delete(id);
      metrics.purgedPictures.inc(queue.length);
      console.log(`camera purged: ${name} (${id})`);
    }, PURGE_AFTER_MS);
    console.log(`camera disconnected: ${name} (${id})`);
  });
});

server.listen(PORT, () => console.log(`aieyes listening on port ${PORT}`));
