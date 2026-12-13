# aieyes

Lets AI agents take pictures with your phone camera over MCP.

Open the web page on a phone and allow camera access. The phone then registers as a camera. Agents connect to the MCP endpoint and call its tools to take pictures.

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

| Path   | What it is                     |
| ------ | ------------------------------ |
| `/`    | Camera page to open on a phone |
| `/mcp` | MCP endpoint (Streamable HTTP) |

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

## MCP tools

- `list_cameras`: lists connected cameras.
- `take_picture`: takes a picture and returns it as a JPEG. Optional `camera_id`; defaults to the most recently connected camera.

Example opencode config:

```json
{
  "mcp": {
    "aieyes": { "type": "remote", "url": "https://<url>/mcp" }
  }
}
```
