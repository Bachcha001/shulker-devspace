import {
  array,
  boolean,
  defineApp,
  defineProvider,
  mutation,
  number,
  object,
  query,
  router,
  secrets,
  string,
  type MutationContext,
  type QueryContext,
} from "apps";

/**
 * One Shulker DevSpace API key per account. Every container a key can see joins the
 * dynamic registry, so a sandbox is added or removed by connecting a key or by
 * creating/deleting the container in Shulker. No container is hardcoded.
 */
const shulker = defineProvider({
  name: "Shulker DevSpace",
  hosts: ["shulker.in"],
  auth: {
    apiKey: secrets({
      label: "Shulker API key",
      guide: `## Where to find the key

Open your Shulker DevSpace dashboard and create an API key. It starts with \`shulker_ds_\`.

Tick the DevSpace permissions the key should have — the tools that need a permission you
did not grant fail with \`permission_denied\`. \`devspace.exec\` means root-equivalent on the
containers the key can reach.

The key is stored by Executor and only sent to \`shulker.in\`. Connect another key as a
second account to manage another set of containers.`,
      fields: object({
        key: string({
          minLength: 1,
          title: "API key",
          description: "Your Shulker DevSpace API key, which starts with `shulker_ds_`.",
        }),
      }),
    }),
  },
});

const requirements = { user: { accounts: { shulker: shulker.many() } } };

type QueryCtx = QueryContext<typeof requirements, "user">;
type MutationCtx = MutationContext<typeof requirements, "user">;
type Account = QueryCtx["user"]["accounts"]["shulker"][number];
type Ctx = QueryCtx | MutationCtx;

type CallCtx = {
  readonly fetch: (input: string, init?: RequestInit) => Promise<Response>;
  readonly signal: AbortSignal;
};

const BASE_URL = "https://shulker.in/api/devspace-v1.0/";

function recordOf(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function textOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function pick(value: unknown, path: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    const record = recordOf(current);
    if (record === undefined) return undefined;
    current = record[key];
  }
  return current;
}

function label(account: Account): string {
  const named = account as unknown as { name?: string; id: string };
  return named.name ?? named.id;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64Of(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1];
    const c = bytes[i + 2];
    out += B64[a >> 2]!;
    out += B64[((a & 3) << 4) | ((b ?? 0) >> 4)]!;
    out += b === undefined ? "=" : B64[(((b ?? 0) & 15) << 2) | ((c ?? 0) >> 6)]!;
    out += c === undefined ? "=" : B64[(c ?? 0) & 63]!;
  }
  return out;
}

/** Calls the API and returns its `data` field, which is the node payload. */
async function callApi(
  ctx: CallCtx,
  account: Account,
  action: string,
  params: Record<string, unknown>,
  method: "GET" | "POST",
  raw?: boolean,
): Promise<unknown> {
  const url = new URL(BASE_URL);
  url.searchParams.set("action", action);
  const headers: Record<string, string> = {
    Accept: raw === true ? "*/*" : "application/json",
    "X-API-Key": account.fields.key,
  };
  let body: string | undefined;
  if (method === "GET") {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
  } else {
    headers["content-type"] = "application/json";
    body = JSON.stringify(params);
  }
  const response = await ctx.fetch(url.toString(), { method, headers, body, signal: ctx.signal });

  if (raw === true) {
    if (!response.ok) {
      const failure = await response.text();
      throw new Error(`Shulker ${action} failed with HTTP ${response.status}: ${failure.slice(0, 1500)}`);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
      content_base64: base64Of(bytes),
      bytes: bytes.length,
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

function entries(value: unknown, key: string): unknown[] {
  const list = pick(value, [key]);
  return Array.isArray(list) ? list : [];
}

async function resolveAccount(
  ctx: CallCtx & { user: { accounts: { shulker: readonly Account[] } } },
  requested: string | undefined,
  containerName?: string,
): Promise<Account> {
  const accounts = ctx.user.accounts.shulker;
  if (accounts.length === 0) {
    throw new Error(
      "No Shulker account is linked. Connect a Shulker API key to this app, then call the tool again.",
    );
  }
  if (requested !== undefined) {
    const match = accounts.find(
      (candidate) =>
        label(candidate).toLowerCase() === requested.toLowerCase() || candidate.id === requested,
    );
    if (match === undefined) {
      throw new Error(
        `No linked Shulker account is named "${requested}". Linked accounts: ${accounts
          .map(label)
          .join(", ")}.`,
      );
    }
    return match;
  }
  if (accounts.length === 1) return accounts[0]!;
  if (containerName !== undefined) {
    for (const account of accounts) {
      try {
        const list = await callApi(ctx, account, "list", {}, "GET");
        const owns = entries(list, "containers").some(
          (entry) => textOf(pick(entry, ["server_name"])) === containerName,
        );
        if (owns) return account;
      } catch {
        // A key that cannot list is skipped; another linked key may own the container.
      }
    }
    throw new Error(`No linked Shulker account can see a container named "${containerName}".`);
  }
  return accounts[0]!;
}

const accountField = string({
  minLength: 1,
  description: "Optional linked Shulker account name, when more than one key is connected.",
}).optional();

const containerName = string({
  minLength: 1,
  description: "Container name exactly as shulker_list_sandboxes returns it.",
});

const account = { account: accountField };
const container = { container_name: containerName, account: accountField };

/** Renames our input names to the API's, drops undefined values, and sends the call. */
const RENAMES: Record<string, string> = {
  container_name: "server_name",
  command: "cmd",
  path: "file",
};

function toParams(input: Record<string, unknown>, extra: Record<string, string> = {}) {
  const params: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === "account" || value === undefined) continue;
    params[extra[key] ?? RENAMES[key] ?? key] = value;
  }
  return params;
}

async function run(
  ctx: Ctx,
  input: { container_name: string; account?: string } & Record<string, unknown>,
  action: string,
  method: "GET" | "POST" = "POST",
  extra: Record<string, string> = {},
  raw?: boolean,
): Promise<Record<string, unknown>> {
  const linked = await resolveAccount(ctx, input.account, input.container_name);
  const data = await callApi(ctx, linked, action, toParams(input, extra), method, raw);
  return { account: label(linked), container_name: input.container_name, data };
}

// ------------------------------------------------------------------ meta

export const shulkerWhoami = query(
  {
    description:
      "Show the Shulker user and API key behind each linked account, the permissions the key holds and its rate limit.",
    input: object({ ...account }),
  },
  async (ctx: QueryCtx, input) => {
    const results = [];
    for (const linked of ctx.user.accounts.shulker) {
      if (input.account !== undefined && label(linked) !== input.account) continue;
      try {
        results.push({ account: label(linked), ...(recordOf(await callApi(ctx, linked, "whoami", {}, "GET")) ?? {}) });
      } catch (error) {
        results.push({ account: label(linked), error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { accounts: results };
  },
);

export const shulkerActions = query(
  {
    description:
      "Return Shulker's runtime catalog of every API action with its permission, HTTP method and whether it needs a confirmation.",
    input: object({ ...account }),
  },
  async (ctx: QueryCtx, input) => {
    const linked = await resolveAccount(ctx, input.account);
    return { data: await callApi(ctx, linked, "actions", {}, "GET") };
  },
);

// -------------------------------------------------------------- listing

export const shulkerListSandboxes = query(
  {
    description:
      "List every Shulker DevSpace container reachable from your linked keys, with name, status, cpu, ram, storage, plan, node and expiry. This is the registry: no container is hardcoded.",
    input: object({
      search: string({ description: "Optional name filter." }).optional(),
      limit: number({ description: "Optional page size, 1–200." }).optional(),
      offset: number({ description: "Optional pagination offset." }).optional(),
      ...account,
    }),
  },
  async (ctx: QueryCtx, input) => {
    const accounts = ctx.user.accounts.shulker;
    if (accounts.length === 0) {
      return {
        connected: false,
        message: "No Shulker account is linked yet. Connect a Shulker API key to load your sandboxes.",
        accounts: [],
        count: 0,
      };
    }
    const results = [];
    let count = 0;
    for (const linked of accounts) {
      if (input.account !== undefined && label(linked) !== input.account) continue;
      try {
        const data = await callApi(
          ctx,
          linked,
          "list",
          { search: input.search, limit: input.limit, offset: input.offset },
          "GET",
        );
        const containers = entries(data, "containers").map((entry) => ({
          name: textOf(pick(entry, ["server_name"])),
          id: pick(entry, ["id"]) ?? null,
          status: textOf(pick(entry, ["status"])),
          cpu: textOf(pick(entry, ["resources", "vcpus"])),
          ram: textOf(pick(entry, ["resources", "ram_mb"])),
          storage: textOf(pick(entry, ["resources", "storage_gb"])),
          plan: textOf(pick(entry, ["plan"])),
          node: textOf(pick(entry, ["node"])),
          valid_until: textOf(pick(entry, ["valid_until"])),
          expired: pick(entry, ["expired"]) ?? null,
          raw: entry,
        }));
        count += containers.length;
        results.push({
          account: label(linked),
          total: pick(data, ["total"]) ?? containers.length,
          containers,
          error: null,
        });
      } catch (error) {
        results.push({
          account: label(linked),
          containers: [],
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { connected: true, accounts: results, count };
  },
);

export const shulkerView = query(
  {
    description:
      "Container metadata from Shulker's records: role, plan, expiry, resources, node, port limits and published URL.",
    input: object({ ...container }),
  },
  async (ctx: QueryCtx, input) => await run(ctx, input, "view", "GET"),
);

export const shulkerInfo = query(
  {
    description:
      "Live state from the container's node: running, status, cpu/ram/disk percent and image, plus the raw container payload.",
    input: object({ ...container }),
  },
  async (ctx: QueryCtx, input) => await run(ctx, input, "info", "GET"),
);

// ------------------------------------------------------------ lifecycle

export const shulkerStart = mutation(
  { description: "Start a stopped container.", input: object({ ...container }) },
  async (ctx: MutationCtx, input) => await run(ctx, input, "start"),
);

export const shulkerStop = mutation(
  { description: "Stop a running container.", input: object({ ...container }) },
  async (ctx: MutationCtx, input) => await run(ctx, input, "stop"),
);

export const shulkerRestart = mutation(
  { description: "Restart a container.", input: object({ ...container }) },
  async (ctx: MutationCtx, input) => await run(ctx, input, "restart"),
);

export const shulkerReinstall = mutation(
  {
    description:
      "Recreate the container from a fresh image, wiping its files, env vars and startup config. Set confirm to the container name.",
    input: object({
      ...container,
      confirm: string({ minLength: 1, description: "Must equal container_name exactly." }),
      image: string({ description: "Optional base image to switch to, such as ubuntu:24.04." }).optional(),
    }),
  },
  async (ctx: MutationCtx, input) => {
    if (input.confirm !== input.container_name) {
      throw new Error(`confirm must equal container_name exactly ("${input.container_name}").`);
    }
    return await run(ctx, input, "reinstall");
  },
);

export const shulkerDelete = mutation(
  {
    description:
      "Permanently delete a container. Set confirm to the container name. The purchase survives and can be redeployed until it expires.",
    input: object({
      ...container,
      confirm: string({ minLength: 1, description: "Must equal container_name exactly." }),
    }),
  },
  async (ctx: MutationCtx, input) => {
    if (input.confirm !== input.container_name) {
      throw new Error(`confirm must equal container_name exactly ("${input.container_name}").`);
    }
    return await run(ctx, input, "delete");
  },
);

export const shulkerLogs = query(
  {
    description: "Return the container's most recent log lines.",
    input: object({
      ...container,
      lines: number({ description: "How many lines, 1–1000. Default 100." }).optional(),
    }),
  },
  async (ctx: QueryCtx, input) => await run(ctx, input, "logs", "GET"),
);

// ---------------------------------------------------------------- files

export const shulkerFilesList = query(
  {
    description: "List files and directories at a path inside a container.",
    input: object({
      ...container,
      path: string({ minLength: 1, description: "Absolute directory path, such as /home." }),
      account: accountField,
    }),
  },
  async (ctx: QueryCtx, input) => await run(ctx, input, "files_list", "GET", { path: "path" }),
);

export const shulkerFilesRead = query(
  {
    description: "Read a file inside a container as text.",
    input: object({
      ...container,
      path: string({ minLength: 1, description: "Absolute path of the file." }),
    }),
  },
  async (ctx: QueryCtx, input) => await run(ctx, input, "files_read", "GET"),
);

export const shulkerFilesWrite = mutation(
  {
    description: "Write a text file inside a container, up to 8 MB. Use shulker_files_upload for binary files.",
    input: object({
      ...container,
      path: string({ minLength: 1, description: "Absolute path of the file." }),
      content: string({ description: "Full file content." }),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "files_write"),
);

export const shulkerFilesUpload = mutation(
  {
    description: "Upload a base64 file into a container, up to 512 MB; Shulker chunks larger files itself.",
    input: object({
      ...container,
      destination: string({ minLength: 1, description: "Absolute destination directory, such as /home." }),
      filename: string({ minLength: 1, description: "File name to create." }),
      content_base64: string({ minLength: 1, description: "The file's bytes, base64-encoded." }),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "files_upload"),
);

export const shulkerFilesDownload = query(
  {
    description: "Download a file from a container and return its bytes as base64 with the size.",
    input: object({
      ...container,
      path: string({ minLength: 1, description: "Absolute path of the file." }),
    }),
  },
  async (ctx: QueryCtx, input) => await run(ctx, input, "files_download", "GET", {}, true),
);

export const shulkerFilesCreate = mutation(
  {
    description: "Create an empty file or a directory inside a container.",
    input: object({
      ...container,
      path: string({ minLength: 1, description: "Absolute path to create." }),
      type: string({ description: '"directory" (default) or "file".' }).optional(),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "files_create", "POST", { path: "path" }),
);

export const shulkerFilesRename = mutation(
  {
    description: "Move or rename a file or directory inside a container.",
    input: object({
      ...container,
      source: string({ minLength: 1, description: "Absolute path to move." }),
      destination: string({ minLength: 1, description: "Absolute path to move it to." }),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "files_rename"),
);

export const shulkerFilesDelete = mutation(
  {
    description:
      "Delete up to 100 paths inside a container in one call. System directories need force; / is never deletable.",
    input: object({
      ...container,
      paths: array(string({ minLength: 1, description: "An absolute path to delete." })),
      force: boolean({ description: "Allow deleting protected system directories." }).optional(),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "files_delete"),
);

// ----------------------------------------------------------------- exec

export const shulkerExec = mutation(
  {
    description:
      "Run a shell command inside a container and return its combined output. The exit code is not a top-level field: it is at data.raw.exit_code (and data.raw.timed_out says whether the timeout fired), so read that instead of appending `; echo EXIT:$?`.",
    input: object({
      ...container,
      command: string({ minLength: 1, description: "Shell command to run." }),
      cwd: string({ description: "Optional working directory; runs as cd '<cwd>' && <cmd>." }).optional(),
      timeout: number({ description: "Seconds, 1–300. Default 30." }).optional(),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "exec"),
);

export const shulkerExecStart = mutation(
  {
    description:
      "Start a long-running command in the background and get a process_id for shulker_exec_poll and shulker_exec_input.",
    input: object({
      ...container,
      command: string({ minLength: 1, description: "Shell command to run in the background." }),
      interactive: boolean({ description: "Allow sending stdin later." }).optional(),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "exec_start"),
);

export const shulkerExecPoll = mutation(
  {
    description: "Return output produced since your last poll for a background process, and whether it is still running.",
    input: object({
      ...container,
      process_id: string({ minLength: 1, description: "Process id from shulker_exec_start." }),
      cleanup: boolean({ description: "Free the buffer once finished. Default true." }).optional(),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "exec_poll"),
);

export const shulkerExecInput = mutation(
  {
    description: "Send stdin to a background process started with interactive set.",
    input: object({
      ...container,
      process_id: string({ minLength: 1, description: "Process id from shulker_exec_start." }),
      input: string({ description: "Text to send, up to 64 KB." }),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "exec_input"),
);

export const shulkerExecSignal = mutation(
  {
    description: "Send SIGINT, SIGTERM, SIGKILL or SIGHUP to a background process.",
    input: object({
      ...container,
      process_id: string({ minLength: 1, description: "Process id from shulker_exec_start." }),
      signal: string({ description: "One of SIGINT (default), SIGTERM, SIGKILL, SIGHUP." }).optional(),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "exec_signal"),
);

function parseSse(text: string) {
  let output = "";
  let event = "";
  const summary: Record<string, unknown> = { output: "" };
  for (const line of text.split("\n")) {
    if (line.startsWith("event: ")) {
      event = line.slice(7).trim();
      continue;
    }
    if (!line.startsWith("data: ")) continue;
    let data: unknown;
    try {
      data = JSON.parse(line.slice(6));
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

export const shulkerExecStream = mutation(
  {
    description:
      "Run a command with live SSE output and return the collected output plus the exit event. Timeout up to 900 seconds.",
    input: object({
      ...container,
      command: string({ minLength: 1, description: "Shell command to run." }),
      cwd: string({ description: "Optional working directory." }).optional(),
      timeout: number({ description: "Seconds, 1–900. Default 60." }).optional(),
    }),
  },
  async (ctx: MutationCtx, input) => {
    const linked = await resolveAccount(ctx, input.account, input.container_name);
    const url = new URL(BASE_URL);
    url.searchParams.set("action", "exec_stream");
    const response = await ctx.fetch(url.toString(), {
      method: "POST",
      headers: {
        Accept: "text/event-stream",
        "content-type": "application/json",
        "X-API-Key": linked.fields.key,
      },
      body: JSON.stringify({
        server_name: input.container_name,
        cmd: input.command,
        cwd: input.cwd,
        timeout: input.timeout,
      }),
      signal: ctx.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Shulker exec_stream failed with HTTP ${response.status}: ${text.slice(0, 1500)}`);
    }
    return { account: label(linked), container_name: input.container_name, ...parseSse(text) };
  },
);

// ------------------------------------------------------------------ env

export const shulkerEnvList = query(
  {
    description: "List a container's environment variables. PATH and similar appear only with include_system.",
    input: object({
      ...container,
      include_system: boolean({ description: "Include PATH, HOME and similar." }).optional(),
    }),
  },
  async (ctx: QueryCtx, input) => await run(ctx, input, "env_list", "GET"),
);

export const shulkerEnvSet = mutation(
  {
    description:
      "Create or update environment variables. Each variable is one node call, so large batches take minutes.",
    input: object({
      ...container,
      variables: array(
        object({
          key: string({ minLength: 1, description: "Variable name, such as NODE_ENV." }),
          value: string({ description: "Value." }),
        }),
      ),
    }),
  },
  async (ctx: MutationCtx, input) => {
    const variables: Record<string, string> = {};
    for (const entry of input.variables) variables[entry.key] = entry.value;
    const linked = await resolveAccount(ctx, input.account, input.container_name);
    // The API takes one object; sending the list form is still accepted by the node, so send the map.
    const data = await callApi(
      ctx,
      linked,
      "env_set",
      { server_name: input.container_name, variables },
      "POST",
    );
    return { account: label(linked), container_name: input.container_name, data };
  },
);

export const shulkerEnvDelete = mutation(
  {
    description: "Delete environment variables from a container by name.",
    input: object({
      ...container,
      keys: array(string({ minLength: 1, description: "A variable name to delete." })),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "env_delete"),
);

// -------------------------------------------------------------- startup

export const shulkerStartupGet = query(
  { description: "Read the container's startup configuration.", input: object({ ...container }) },
  async (ctx: QueryCtx, input) => await run(ctx, input, "startup_get", "GET"),
);

export const shulkerStartupSet = mutation(
  {
    description:
      'Set how the container starts: "default" (image defaults), "script" (runs a script file) or "custom" (wrapper command).',
    input: object({
      ...container,
      type: string({ description: '"default", "script" or "custom".' }),
      command: string({ description: "For custom: the command to run." }).optional(),
      script_path: string({ description: "For script: path inside the container, such as /startup.sh." }).optional(),
      apply: boolean({ description: "Apply immediately." }).optional(),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "startup_set", "POST", { command: "command" }),
);

// ---------------------------------------------------------------- ports

export const shulkerPortsList = query(
  {
    description: "List forwarded ports with host ports and addresses, plus port limits and the published URL.",
    input: object({ ...container }),
  },
  async (ctx: QueryCtx, input) => await run(ctx, input, "ports_list", "GET"),
);

export const shulkerPortsAdd = mutation(
  {
    description:
      "Forward a container port. This recreates the container to apply the mapping, so batch port changes before starting workloads.",
    input: object({
      ...container,
      container_port: number({ description: "Port the app listens on inside the container." }),
      protocol: string({ description: '"tcp" (default) or "udp".' }).optional(),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "ports_add"),
);

export const shulkerPortsRemove = mutation(
  {
    description: "Remove a forwarded port by its host port. Also recreates the container.",
    input: object({
      ...container,
      host_port: number({ description: "Host port currently mapped, from shulker_ports_list." }),
    }),
  },
  async (ctx: MutationCtx, input) => await run(ctx, input, "ports_remove"),
);

export const shulkerPortsPublish = mutation(
  {
    description:
      "Publish the container at https://<name>-devspace-app.shulker.in. Shulker points the URL at the first TCP mapping unless host_port is given; pass container_port to resolve it from the forwarding list.",
    input: object({
      ...container,
      container_port: number({
        description: "Container port whose forwarding should receive the URL.",
      }).optional(),
      host_port: number({ description: "Host port to point the URL at directly." }).optional(),
      replace: boolean({ description: "Override an existing published URL." }).optional(),
    }),
  },
  async (ctx: MutationCtx, input) => {
    const linked = await resolveAccount(ctx, input.account, input.container_name);
    let hostPort = input.host_port;
    if (hostPort === undefined && input.container_port !== undefined) {
      const listing = await callApi(
        ctx,
        linked,
        "ports_list",
        { server_name: input.container_name },
        "GET",
      );
      const match = entries(listing, "ports").find(
        (entry) => String(pick(entry, ["container_port"])) === String(input.container_port),
      );
      if (match === undefined) {
        throw new Error(
          `Port ${input.container_port} is not forwarded yet. Add it with shulker_ports_add first.`,
        );
      }
      const mapped = textOf(pick(match, ["host_port"]));
      hostPort = mapped === null ? undefined : Number.parseInt(mapped, 10);
    }
    const data = await callApi(
      ctx,
      linked,
      "ports_publish",
      { server_name: input.container_name, host_port: hostPort, replace: input.replace },
      "POST",
    );
    return {
      account: label(linked),
      container_name: input.container_name,
      url: textOf(pick(data, ["url"])) ?? `https://${input.container_name}-devspace-app.shulker.in`,
      data,
    };
  },
);

// ------------------------------------------------------------ templates

export const shulkerTemplatesList = query(
  {
    description: "Browse Shulker's public DevSpace templates that can be applied to a container.",
    input: object({
      search: string({ description: "Optional name filter." }).optional(),
      limit: number({ description: "Optional page size." }).optional(),
      ...account,
    }),
  },
  async (ctx: QueryCtx, input) => {
    const linked = await resolveAccount(ctx, input.account);
    const data = await callApi(
      ctx,
      linked,
      "templates_list",
      { search: input.search, limit: input.limit },
      "GET",
    );
    return { account: label(linked), count: pick(data, ["count"]) ?? null, templates: entries(data, "templates") };
  },
);

export const shulkerTemplateApply = mutation(
  {
    description: "Apply a template to a container, overwriting files. Set confirm to the container name.",
    input: object({
      ...container,
      template_id: string({ minLength: 1, description: "Template id from shulker_templates_list." }),
      confirm: string({ minLength: 1, description: "Must equal container_name exactly." }),
    }),
  },
  async (ctx: MutationCtx, input) => {
    if (input.confirm !== input.container_name) {
      throw new Error(`confirm must equal container_name exactly ("${input.container_name}").`);
    }
    return await run(ctx, input, "template_apply");
  },
);

// --------------------------------------------------------------- deploy

export const shulkerPlans = query(
  {
    description:
      "Available plans with prices and resources, regions and node load, and the Purple Wallet balance a deploy needs.",
    input: object({ ...account }),
  },
  async (ctx: QueryCtx, input) => {
    const linked = await resolveAccount(ctx, input.account);
    return { account: label(linked), data: await callApi(ctx, linked, "plans", {}, "GET") };
  },
);

export const shulkerCreate = mutation(
  {
    description:
      "Deploy a new container. This charges your Purple Wallet in INR and needs at least ₹87; the free plan allows one container. Pass an idempotency_key so a retry cannot charge twice.",
    input: object({
      server_name: string({
        minLength: 3,
        description: "3–40 characters: lowercase letters, digits, - and _, starting with a letter or digit.",
      }),
      plan: string({ description: "Plan key from shulker_plans, such as pro. Default essential." }).optional(),
      image: string({ description: "Docker image, such as python:3.12-slim. Default ubuntu:22.04." }).optional(),
      tenure: string({ description: '"monthly" (default) or "quarterly".' }).optional(),
      idempotency_key: string({
        description: "1–64 characters of A–Z a–z 0–9 _ -. Reusing it returns the original transaction.",
      }).optional(),
      node: string({ description: "Optional exact node name." }).optional(),
      region: string({ description: "Optional region, such as eu-west." }).optional(),
      ...account,
    }),
  },
  async (ctx: MutationCtx, input) => {
    if (!/^[a-z0-9][a-z0-9_-]{2,39}$/.test(input.server_name)) {
      throw new Error(
        "server_name must be 3–40 characters of lowercase letters, digits, - and _, starting with a letter or digit.",
      );
    }
    const linked = await resolveAccount(ctx, input.account);
    const data = await callApi(
      ctx,
      linked,
      "create",
      {
        server_name: input.server_name,
        plan: input.plan,
        image: input.image,
        tenure: input.tenure,
        node: input.node,
        region: input.region,
        idempotency_key: input.idempotency_key,
      },
      "POST",
    );
    return { account: label(linked), data };
  },
);

export default defineApp(requirements, {
  tools: router({
    shulker_whoami: shulkerWhoami,
    shulker_actions: shulkerActions,
    shulker_list_sandboxes: shulkerListSandboxes,
    shulker_view: shulkerView,
    shulker_info: shulkerInfo,
    shulker_start: shulkerStart,
    shulker_stop: shulkerStop,
    shulker_restart: shulkerRestart,
    shulker_reinstall: shulkerReinstall,
    shulker_delete: shulkerDelete,
    shulker_logs: shulkerLogs,
    shulker_files_list: shulkerFilesList,
    shulker_files_read: shulkerFilesRead,
    shulker_files_write: shulkerFilesWrite,
    shulker_files_upload: shulkerFilesUpload,
    shulker_files_download: shulkerFilesDownload,
    shulker_files_create: shulkerFilesCreate,
    shulker_files_rename: shulkerFilesRename,
    shulker_files_delete: shulkerFilesDelete,
    shulker_exec: shulkerExec,
    shulker_exec_start: shulkerExecStart,
    shulker_exec_poll: shulkerExecPoll,
    shulker_exec_input: shulkerExecInput,
    shulker_exec_signal: shulkerExecSignal,
    shulker_exec_stream: shulkerExecStream,
    shulker_env_list: shulkerEnvList,
    shulker_env_set: shulkerEnvSet,
    shulker_env_delete: shulkerEnvDelete,
    shulker_startup_get: shulkerStartupGet,
    shulker_startup_set: shulkerStartupSet,
    shulker_ports_list: shulkerPortsList,
    shulker_ports_add: shulkerPortsAdd,
    shulker_ports_remove: shulkerPortsRemove,
    shulker_ports_publish: shulkerPortsPublish,
    shulker_templates_list: shulkerTemplatesList,
    shulker_template_apply: shulkerTemplateApply,
    shulker_plans: shulkerPlans,
    shulker_create: shulkerCreate,
  }),
});
