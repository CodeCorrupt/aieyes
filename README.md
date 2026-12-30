# aieyes

Lets AI agents see what you photograph with your phone, over MCP.

Open the web page on a phone, allow camera access and take photos, or upload images already on the phone. They queue up until the agent is ready to look at them, and you can delete any it hasn't seen yet. The agent can also ask for specific photos and send you feedback, which appear on the page.

Turn on **Hands-free** on the page to let the agent take photos itself. It can only do so while the switch is on.

The phone keeps each photo until the agent has seen it and sends it again if the server restarts. The server keeps everything in memory only. If the phone is disconnected for 30 minutes, its queue and messages are deleted.

## Run

```
cd server
npm install
npm start
```

Or with Docker:

```
docker run -p 8080:8080 ghcr.io/codecorrupt/aieyes
```

| Path       | What it is                     |
| ---------- | ------------------------------ |
| `/`        | Camera page to open on a phone |
| `/mcp`     | MCP endpoint (Streamable HTTP) |
| `/metrics` | Prometheus metrics             |

### Docker Compose Variables

| Variable            | Default | Description                          |
| ------------------- | ------- | ------------------------------------ |
| `AIEYES_HTTP_PORT`  | `8080`  | Port for HTTP                        |
| `AIEYES_HTTPS_PORT` | `8443`  | Port for HTTPS (`nginx` profile)     |

## HTTPS

Phone browsers only allow camera access on HTTPS pages (or `localhost`). aieyes serves plain HTTP, so the camera page must be served to the phone over HTTPS through a TLS terminating proxy.

### Running locally with nginx

The compose file has an optional `nginx` profile that serves aieyes over HTTPS with a self-signed certificate:

```
docker compose --profile nginx up
```

To use a different HTTPS port:

```
AIEYES_HTTPS_PORT=9443 docker compose --profile nginx up
```

1. On the phone, open `https://<computer-ip>:8443` (or the port you set).
2. Accept the certificate warning. The certificate is created on first start and kept in `nginx/certs`, so the warning only appears again if that directory is deleted.
3. Tap **Start camera** and allow camera access.

Agents can use the MCP endpoint at `http://localhost:8080/mcp` (or the `AIEYES_HTTP_PORT` you set).

Without `--profile nginx`, `docker compose up` runs only aieyes on port 8080.

## Add to the home screen

The camera page can be added to a phone's home screen, where it opens full screen like an app. It needs HTTPS with a certificate the phone trusts, so accepting a warning for a self-signed certificate may not be enough.

- **Android:** tap **Add to home screen** on the start page. The button is greyed out until you have used the page for about 30 seconds, which is a Chrome rule. **Install** in the browser menu works before that.
- **iPhone and iPad:** in Safari, tap **≡** (iOS 27) or **⋯** (iOS 26) by the address, then **Share** → **View More** → **Add to Home Screen**. The app has its own storage, so it appears as a separate camera from the browser page. iOS asks for camera access each time the app is opened.

## MCP tools

- `list_cameras`: lists cameras, whether each is connected and has hands-free on, and how many pictures are queued.
- `request_picture`: asks the user for a picture, with instructions shown above the viewfinder. Returns immediately.
- `take_picture`: takes a picture and adds it to the queue. Only works while the user has hands-free on.
- `get_pictures`: takes all queued pictures off the queue and returns them as JPEGs. Set `wait_seconds` (up to 50) to wait for one if the queue is empty. Waits for all images of an upload in progress.
- `send_message`: shows the user a message. Set `done` to say no more pictures are needed.

All except `list_cameras` accept an optional `camera_id`, which defaults to the most recently connected camera.

Example opencode config:

```json
{
  "mcp": {
    "aieyes": { "type": "remote", "url": "https://<url>/mcp" }
  }
}
```

## Metrics

`/metrics` serves Prometheus metrics: connected phones and agents, queued pictures per phone, picture and tool call counts, and how long hands-free captures take. aieyes metrics start with `aieyes_`; the rest describe the Node.js process.

- `aieyes_agents_connected` only counts agents that hold an MCP event stream open, which some clients don't do.
- `/metrics` has no authentication and includes camera IDs. Block it in your proxy if the server is reachable by people you don't trust.
