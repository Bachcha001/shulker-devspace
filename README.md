# Shulker DevSpace Standalone MCP Server

Standalone **Streamable HTTP** MCP server wrapping all **38 tools** of the
[Shulker DevSpace API](https://shulker.in/api/devspace-v1.0/).

Runs in **stateless mode** (`sessionIdGenerator: undefined`) so each request is
isolated and API keys are never stored on the server.

## Quick start

```bash
npm install
npm run build
npm start
```

Server listens on `http://0.0.0.0:8000` by default:
- `POST /mcp` — Streamable HTTP MCP endpoint
- `GET /health` — Health check
- `GET /` — Server info

## Authentication

Pass your Shulker DevSpace API key (`shulker_ds_...`) on every request using either header:

- `X-API-Key: shulker_ds_YOUR_KEY`
- `Authorization: Bearer shulker_ds_YOUR_KEY`

Example client config:

```json
{
  "mcpServers": {
    "shulker-devspace": {
      "url": "https://shulker-mcp.rakazo.dpdns.org/mcp",
      "headers": {
        "X-API-Key": "shulker_ds_YOUR_KEY"
      }
    }
  }
}
```

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8000` | HTTP listen port |
| `HOST` | `0.0.0.0` | HTTP listen host |
| `ALLOWED_ORIGINS` | `*` | Comma-separated allowed CORS origins |
| `MAX_BODY_SIZE` | `10mb` | Express JSON request body limit |
| `RATE_LIMIT_PER_MIN` | `120` | Per-IP sliding-window limit (0 disables) |
| `MAX_DOWNLOAD_BYTES` | `8388608` | Max bytes for `shulker_files_download` (8 MB) |
| `MAX_STREAM_TIMEOUT_SEC` | `120` | Max timeout for `shulker_exec_stream` |
