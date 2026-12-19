export const BASE_URL = "https://shulker.in/api/devspace-v1.0/";

export const DEFAULT_MAX_DOWNLOAD_BYTES = Number.parseInt(
  process.env.MAX_DOWNLOAD_BYTES ?? String(8 * 1024 * 1024),
  10,
);

export const DEFAULT_STREAM_MAX_TIMEOUT_SEC = Number.parseInt(
  process.env.MAX_STREAM_TIMEOUT_SEC ?? "120",
  10,
);

export function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function textOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function pick(value: unknown, path: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    const record = recordOf(current);
    if (record === undefined) return undefined;
    current = record[key];
  }
  return current;
}

export function entries(value: unknown, key: string): unknown[] {
  const list = pick(value, [key]);
  return Array.isArray(list) ? list : [];
}

export const RENAMES: Record<string, string> = {
  container_name: "server_name",
  command: "cmd",
  path: "file",
};

export function toParams(
  input: Record<string, unknown>,
  extra: Record<string, string> = {},
): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "account" || value === undefined) continue;
    params[extra[key] ?? RENAMES[key] ?? key] = value;
  }
  return params;
}

export function requireApiKey(apiKey: string | undefined): string {
  const key = apiKey?.trim();
  if (!key) {
    throw new Error(
      "Missing Shulker API key. Pass your `shulker_ds_...` key in the `X-API-Key` header or `Authorization: Bearer <key>` header.",
    );
  }
  return key;
}

export async function callApi(
  apiKey: string,
  action: string,
  params: Record<string, unknown>,
  method: "GET" | "POST",
  opts: { raw?: boolean; signal?: AbortSignal } = {},
): Promise<unknown> {
  const key = requireApiKey(apiKey);
  const url = new URL(BASE_URL);
  url.searchParams.set("action", action);

  const headers: Record<string, string> = {
    Accept: opts.raw === true ? "*/*" : "application/json",
    "X-API-Key": key,
  };

  let body: string | undefined;
  if (method === "GET") {
    for (const [k, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) url.searchParams.set(k, String(value));
    }
  } else {
    headers["content-type"] = "application/json";
    body = JSON.stringify(params);
  }

  const response = await fetch(url.toString(), {
    method,
    headers,
    body,
    signal: opts.signal,
  });

  if (opts.raw === true) {
    if (!response.ok) {
      const failure = await response.text();
      throw new Error(
        `Shulker ${action} failed with HTTP ${response.status}: ${failure.slice(0, 1500)}`,
      );
    }
    const contentLengthHeader = response.headers.get("content-length");
    if (contentLengthHeader) {
      const declared = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declared) && declared > DEFAULT_MAX_DOWNLOAD_BYTES) {
        throw new Error(
          `File size (${declared} bytes) exceeds MAX_DOWNLOAD_BYTES (${DEFAULT_MAX_DOWNLOAD_BYTES}).`,
        );
      }
    }
    const buf = await response.arrayBuffer();
    if (buf.byteLength > DEFAULT_MAX_DOWNLOAD_BYTES) {
      throw new Error(
        `Downloaded file (${buf.byteLength} bytes) exceeds MAX_DOWNLOAD_BYTES (${DEFAULT_MAX_DOWNLOAD_BYTES}).`,
      );
    }
    return {
      content_base64: Buffer.from(buf).toString("base64"),
      bytes: buf.byteLength,
      content_disposition: response.headers.get("content-disposition"),
    };
  }

  const text = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = text;
  }

  const record = recordOf(payload);
  if (!response.ok || record?.["success"] === false) {
    const error = recordOf(record?.["error"]);
    const code = textOf(error?.["code"]) ?? String(response.status);
    const message = textOf(error?.["message"]) ?? text.slice(0, 1500);
    const permission = textOf(error?.["required_permission"]);
    throw new Error(
      `Shulker ${action} failed [${code}]: ${message}${
        permission === null ? "" : ` — the key needs permission ${permission}`
      }`,
    );
  }
  return record?.["data"] ?? payload;
}

export function parseSse(text: string): Record<string, unknown> {
  let output = "";
  let event = "";
  const summary: Record<string, unknown> = { output: "" };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
      continue;
    }
    if (!line.startsWith("data:")) continue;
    const rawData = line.slice(5).trim();
    if (!rawData) continue;

    let data: unknown;
    try {
      data = JSON.parse(rawData);
    } catch {
      continue;
    }
    if (event === "output") output += textOf(pick(data, ["data"])) ?? "";
    if (event === "start") summary["process_id"] = pick(data, ["process_id"]) ?? null;
    if (event === "exit") {
      summary["status"] = pick(data, ["status"]) ?? null;
      summary["duration_ms"] = pick(data, ["duration_ms"]) ?? null;
    }
    if (event === "timeout") summary["timed_out"] = true;
    if (event === "error") summary["error"] = pick(data, ["message"]) ?? null;
  }
  summary["output"] = output;
  return summary;
}

export async function runContainerAction(
  apiKey: string,
  input: { container_name: string } & Record<string, unknown>,
  action: string,
  method: "GET" | "POST" = "POST",
  extra: Record<string, string> = {},
  raw = false,
): Promise<Record<string, unknown>> {
  const data = await callApi(apiKey, action, toParams(input, extra), method, { raw });
  return { container_name: input.container_name, data };
}
