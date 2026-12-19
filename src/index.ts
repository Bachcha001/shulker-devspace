import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type Request, type Response, type NextFunction } from "express";
import { TOOL_COUNT, registerShulkerTools } from "./tools.js";

const PORT = Number.parseInt(process.env.PORT ?? "8000", 10);
const HOST = process.env.HOST ?? "0.0.0.0";
const MAX_BODY_SIZE = process.env.MAX_BODY_SIZE ?? "10mb";
const RATE_LIMIT_PER_MIN = Number.parseInt(process.env.RATE_LIMIT_PER_MIN ?? "120", 10);
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? "*")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

function extractApiKey(req: Request): string | undefined {
  const headerKey = req.header("x-api-key");
  if (headerKey && headerKey.trim().length > 0) {
    return headerKey.trim();
  }
  const auth = req.header("authorization");
  if (auth && auth.toLowerCase().startsWith("bearer ")) {
    const token = auth.slice(7).trim();
    if (token.length > 0) return token;
  }
  return undefined;
}

function getClientIp(req: Request): string {
  const cfIp = req.header("cf-connecting-ip");
  if (cfIp) return cfIp.trim();
  const xff = req.header("x-forwarded-for");
  if (xff) return xff.split(",")[0]?.trim() || req.ip || "unknown";
  return req.ip || "unknown";
}

// Simple in-memory per-IP sliding window rate limiter
const requestBuckets = new Map<string, number[]>();
const WINDOW_MS = 60_000;

function checkRateLimit(ip: string): boolean {
  if (RATE_LIMIT_PER_MIN <= 0) return true;
  const now = Date.now();
  const cutoff = now - WINDOW_MS;
  const timestamps = (requestBuckets.get(ip) ?? []).filter((t) => t > cutoff);
  if (timestamps.length >= RATE_LIMIT_PER_MIN) {
    requestBuckets.set(ip, timestamps);
    return false;
  }
  timestamps.push(now);
  requestBuckets.set(ip, timestamps);
  return true;
}

// Periodically prune stale rate-limit buckets
const pruneTimer = setInterval(() => {
  const cutoff = Date.now() - WINDOW_MS;
  for (const [ip, timestamps] of requestBuckets.entries()) {
    const active = timestamps.filter((t) => t > cutoff);
    if (active.length === 0) requestBuckets.delete(ip);
    else requestBuckets.set(ip, active);
  }
}, WINDOW_MS);
pruneTimer.unref();

const app = express();
app.disable("x-powered-by");

// CORS + Origin check
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.header("origin");
  const allowAll = ALLOWED_ORIGINS.includes("*");

  if (origin) {
    if (allowAll || ALLOWED_ORIGINS.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", allowAll ? "*" : origin);
      res.setHeader("Vary", "Origin");
    } else {
      res.status(403).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Origin not allowed." },
        id: null,
      });
      return;
    }
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }

  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, X-API-Key, Mcp-Session-Id, MCP-Protocol-Version",
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});

app.use(express.json({ limit: MAX_BODY_SIZE }));

app.get("/", (_req: Request, res: Response) => {
  res.json({
    name: "shulker-devspace-mcp",
    version: "1.0.0",
    transport: "streamable-http",
    mode: "stateless",
    endpoint: "/mcp",
    health: "/health",
    tools: TOOL_COUNT,
    auth: {
      headers: ["X-API-Key: shulker_ds_...", "Authorization: Bearer shulker_ds_..."],
      note: "Pass your own Shulker DevSpace API key on each request. Keys are never stored on this server.",
    },
  });
});

app.get("/health", (_req: Request, res: Response) => {
  res.json({
    status: "ok",
    name: "shulker-devspace-mcp",
    version: "1.0.0",
    transport: "streamable-http",
    mode: "stateless",
    tools: TOOL_COUNT,
  });
});

app.post("/mcp", async (req: Request, res: Response) => {
  const ip = getClientIp(req);
  if (!checkRateLimit(ip)) {
    res.status(429).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Rate limit exceeded. Try again in a minute." },
      id: null,
    });
    return;
  }

  const apiKey = extractApiKey(req);
  const server = new McpServer({
    name: "shulker-devspace-mcp",
    version: "1.0.0",
  });
  registerShulkerTools(server, () => apiKey);

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    void transport.close();
    void server.close();
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("[mcp] Error handling request:", error instanceof Error ? error.message : error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null,
      });
    }
  }
});

app.get("/mcp", (_req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed. Use POST /mcp (stateless Streamable HTTP)." },
    id: null,
  });
});

app.delete("/mcp", (_req: Request, res: Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed. Server runs in stateless mode." },
    id: null,
  });
});

const httpServer = app.listen(PORT, HOST, () => {
  console.log(
    `shulker-devspace-mcp listening on http://${HOST}:${PORT} (Streamable HTTP stateless, ${TOOL_COUNT} tools)`,
  );
});

function shutdown(signal: string) {
  console.log(`[mcp] Received ${signal}, shutting down...`);
  httpServer.close(() => {
    clearInterval(pruneTimer);
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
