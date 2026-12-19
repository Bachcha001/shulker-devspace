import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  BASE_URL,
  DEFAULT_STREAM_MAX_TIMEOUT_SEC,
  callApi,
  entries,
  parseSse,
  pick,
  recordOf,
  requireApiKey,
  runContainerAction,
  textOf,
} from "./shulker.js";

const containerName = z
  .string()
  .min(1)
  .describe("Container name exactly as shulker_list_sandboxes returns it.");

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

type ToolHandler<T> = (args: T) => Promise<unknown>;

function addTool<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  description: string,
  inputSchema: S,
  handler: ToolHandler<z.infer<z.ZodObject<S>>>,
) {
  server.registerTool(
    name,
    { description, inputSchema },
    (async (args: unknown) => {
      try {
        const result = await handler(args as z.infer<z.ZodObject<S>>);
        return jsonResult(result);
      } catch (error) {
        return errorResult(error);
      }
    }) as never,
  );
}

export const TOOL_COUNT = 38;

export function registerShulkerTools(server: McpServer, getApiKey: () => string | undefined) {
  const key = () => requireApiKey(getApiKey());

  // ------------------------------------------------------------------ meta
  addTool(
    server,
    "shulker_whoami",
    "Show the Shulker user and API key behind the request, the permissions the key holds and its rate limit.",
    {},
    async () => ({
      accounts: [{ ...(recordOf(await callApi(key(), "whoami", {}, "GET")) ?? {}) }],
    }),
  );

  addTool(
    server,
    "shulker_actions",
    "Return Shulker's runtime catalog of every API action with its permission, HTTP method and whether it needs a confirmation.",
    {},
    async () => ({ data: await callApi(key(), "actions", {}, "GET") }),
  );

  // --------------------------------------------------------------- listing
  addTool(
    server,
    "shulker_list_sandboxes",
    "List every Shulker DevSpace container reachable from your API key, with name, status, cpu, ram, storage, plan, node and expiry.",
    {
      search: z.string().optional().describe("Optional name filter."),
      limit: z.number().optional().describe("Optional page size, 1–200."),
      offset: z.number().optional().describe("Optional pagination offset."),
    },
    async (input) => {
      const data = await callApi(
        key(),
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
      return {
        total: pick(data, ["total"]) ?? containers.length,
        count: containers.length,
        containers,
      };
    },
  );

  addTool(
    server,
    "shulker_view",
    "Container metadata from Shulker's records: role, plan, expiry, resources, node, port limits and published URL.",
    { container_name: containerName },
    async (input) => runContainerAction(key(), input, "view", "GET"),
  );

  addTool(
    server,
    "shulker_info",
    "Live state from the container's node: running, status, cpu/ram/disk percent and image, plus the raw container payload.",
    { container_name: containerName },
    async (input) => runContainerAction(key(), input, "info", "GET"),
  );

  // ------------------------------------------------------------- lifecycle
  addTool(
    server,
    "shulker_start",
    "Start a stopped container.",
    { container_name: containerName },
    async (input) => runContainerAction(key(), input, "start"),
  );

  addTool(
    server,
    "shulker_stop",
    "Stop a running container.",
    { container_name: containerName },
    async (input) => runContainerAction(key(), input, "stop"),
  );

  addTool(
    server,
    "shulker_restart",
    "Restart a container.",
    { container_name: containerName },
    async (input) => runContainerAction(key(), input, "restart"),
  );

  addTool(
    server,
    "shulker_reinstall",
    "Recreate the container from a fresh image, wiping its files, env vars and startup config. Set confirm to the container name.",
    {
      container_name: containerName,
      confirm: z.string().min(1).describe("Must equal container_name exactly."),
      image: z.string().optional().describe("Optional base image to switch to, such as ubuntu:24.04."),
    },
    async (input) => {
      if (input.confirm !== input.container_name) {
        throw new Error(`confirm must equal container_name exactly ("${input.container_name}").`);
      }
      return runContainerAction(key(), input, "reinstall");
    },
  );

  addTool(
    server,
    "shulker_delete",
    "Permanently delete a container. Set confirm to the container name. The purchase survives and can be redeployed until it expires.",
    {
      container_name: containerName,
      confirm: z.string().min(1).describe("Must equal container_name exactly."),
    },
    async (input) => {
      if (input.confirm !== input.container_name) {
        throw new Error(`confirm must equal container_name exactly ("${input.container_name}").`);
      }
      return runContainerAction(key(), input, "delete");
    },
  );

  addTool(
    server,
    "shulker_logs",
    "Return the container's most recent log lines.",
    {
      container_name: containerName,
      lines: z.number().optional().describe("How many lines, 1–1000. Default 100."),
    },
    async (input) => runContainerAction(key(), input, "logs", "GET"),
  );

  // ----------------------------------------------------------------- files
  addTool(
    server,
    "shulker_files_list",
    "List files and directories at a path inside a container.",
    {
      container_name: containerName,
      path: z.string().min(1).describe("Absolute directory path, such as /home."),
    },
    async (input) => runContainerAction(key(), input, "files_list", "GET", { path: "path" }),
  );

  addTool(
    server,
    "shulker_files_read",
    "Read a file inside a container as text.",
    {
      container_name: containerName,
      path: z.string().min(1).describe("Absolute path of the file."),
    },
    async (input) => runContainerAction(key(), input, "files_read", "GET"),
  );

  addTool(
    server,
    "shulker_files_write",
    "Write a text file inside a container, up to 8 MB. Use shulker_files_upload for binary files.",
    {
      container_name: containerName,
      path: z.string().min(1).describe("Absolute path of the file."),
      content: z.string().describe("Full file content."),
    },
    async (input) => runContainerAction(key(), input, "files_write"),
  );

  addTool(
    server,
    "shulker_files_upload",
    "Upload a base64 file into a container (limited by server request body size cap).",
    {
      container_name: containerName,
      destination: z.string().min(1).describe("Absolute destination directory, such as /home."),
      filename: z.string().min(1).describe("File name to create."),
      content_base64: z.string().min(1).describe("The file's bytes, base64-encoded."),
    },
    async (input) => runContainerAction(key(), input, "files_upload"),
  );

  addTool(
    server,
    "shulker_files_download",
    "Download a file from a container and return its bytes as base64 with the size.",
    {
      container_name: containerName,
      path: z.string().min(1).describe("Absolute path of the file."),
    },
    async (input) => runContainerAction(key(), input, "files_download", "GET", {}, true),
  );

  addTool(
    server,
    "shulker_files_create",
    "Create an empty file or a directory inside a container.",
    {
      container_name: containerName,
      path: z.string().min(1).describe("Absolute path to create."),
      type: z.string().optional().describe('"directory" (default) or "file".'),
    },
    async (input) => runContainerAction(key(), input, "files_create", "POST", { path: "path" }),
  );

  addTool(
    server,
    "shulker_files_rename",
    "Move or rename a file or directory inside a container.",
    {
      container_name: containerName,
      source: z.string().min(1).describe("Absolute path to move."),
      destination: z.string().min(1).describe("Absolute path to move it to."),
    },
    async (input) => runContainerAction(key(), input, "files_rename"),
  );

  addTool(
    server,
    "shulker_files_delete",
    "Delete up to 100 paths inside a container in one call. System directories need force; / is never deletable.",
    {
      container_name: containerName,
      paths: z.array(z.string().min(1).describe("An absolute path to delete.")),
      force: z.boolean().optional().describe("Allow deleting protected system directories."),
    },
    async (input) => runContainerAction(key(), input, "files_delete"),
  );

  // ------------------------------------------------------------------ exec
  addTool(
    server,
    "shulker_exec",
    "Run a shell command inside a container and return its combined output. Read data.raw.exit_code and data.raw.timed_out.",
    {
      container_name: containerName,
      command: z.string().min(1).describe("Shell command to run."),
      cwd: z.string().optional().describe("Optional working directory; runs as cd '<cwd>' && <cmd>."),
      timeout: z.number().min(1).max(300).optional().describe("Seconds, 1–300. Default 30."),
    },
    async (input) => runContainerAction(key(), input, "exec"),
  );

  addTool(
    server,
    "shulker_exec_start",
    "Start a long-running command in the background and get a process_id for shulker_exec_poll and shulker_exec_input.",
    {
      container_name: containerName,
      command: z.string().min(1).describe("Shell command to run in the background."),
      interactive: z.boolean().optional().describe("Allow sending stdin later."),
    },
    async (input) => runContainerAction(key(), input, "exec_start"),
  );

  addTool(
    server,
    "shulker_exec_poll",
    "Return output produced since your last poll for a background process, and whether it is still running.",
    {
      container_name: containerName,
      process_id: z.string().min(1).describe("Process id from shulker_exec_start."),
      cleanup: z.boolean().optional().describe("Free the buffer once finished. Default true."),
    },
    async (input) => runContainerAction(key(), input, "exec_poll"),
  );

  addTool(
    server,
    "shulker_exec_input",
    "Send stdin to a background process started with interactive set.",
    {
      container_name: containerName,
      process_id: z.string().min(1).describe("Process id from shulker_exec_start."),
      input: z.string().describe("Text to send, up to 64 KB."),
    },
    async (input) => runContainerAction(key(), input, "exec_input"),
  );

  addTool(
    server,
    "shulker_exec_signal",
    "Send SIGINT, SIGTERM, SIGKILL or SIGHUP to a background process.",
    {
      container_name: containerName,
      process_id: z.string().min(1).describe("Process id from shulker_exec_start."),
      signal: z.string().optional().describe("One of SIGINT (default), SIGTERM, SIGKILL, SIGHUP."),
    },
    async (input) => runContainerAction(key(), input, "exec_signal"),
  );

  addTool(
    server,
    "shulker_exec_stream",
    `Run a command with live SSE output and return the collected output plus the exit event. Timeout capped at ${DEFAULT_STREAM_MAX_TIMEOUT_SEC}s.`,
    {
      container_name: containerName,
      command: z.string().min(1).describe("Shell command to run."),
      cwd: z.string().optional().describe("Optional working directory."),
      timeout: z
        .number()
        .min(1)
        .max(DEFAULT_STREAM_MAX_TIMEOUT_SEC)
        .optional()
        .describe(`Seconds, 1–${DEFAULT_STREAM_MAX_TIMEOUT_SEC}. Default 60.`),
    },
    async (input) => {
      const apiKey = key();
      const timeoutSec = Math.min(input.timeout ?? 60, DEFAULT_STREAM_MAX_TIMEOUT_SEC);
      const url = new URL(BASE_URL);
      url.searchParams.set("action", "exec_stream");

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), (timeoutSec + 10) * 1000);
      try {
        const response = await fetch(url.toString(), {
          method: "POST",
          headers: {
            Accept: "text/event-stream",
            "content-type": "application/json",
            "X-API-Key": apiKey,
          },
          body: JSON.stringify({
            server_name: input.container_name,
            cmd: input.command,
            cwd: input.cwd,
            timeout: timeoutSec,
          }),
          signal: controller.signal,
        });
        const text = await response.text();
        if (!response.ok) {
          throw new Error(
            `Shulker exec_stream failed with HTTP ${response.status}: ${text.slice(0, 1500)}`,
          );
        }
        const contentType = response.headers.get("content-type") ?? "";
        if (contentType.includes("application/json")) {
          let payload: unknown = text;
          try {
            payload = JSON.parse(text);
          } catch {
            // ignore
          }
          const rec = recordOf(payload);
          if (rec?.["success"] === false) {
            const err = recordOf(rec["error"]);
            throw new Error(
              `Shulker exec_stream failed [${textOf(err?.["code"]) ?? "error"}]: ${
                textOf(err?.["message"]) ?? text.slice(0, 1500)
              }`,
            );
          }
          return { container_name: input.container_name, raw: payload };
        }
        return { container_name: input.container_name, ...parseSse(text) };
      } finally {
        clearTimeout(timer);
      }
    },
  );

  // ------------------------------------------------------------------- env
  addTool(
    server,
    "shulker_env_list",
    "List a container's environment variables. PATH and similar appear only with include_system.",
    {
      container_name: containerName,
      include_system: z.boolean().optional().describe("Include PATH, HOME and similar."),
    },
    async (input) => runContainerAction(key(), input, "env_list", "GET"),
  );

  addTool(
    server,
    "shulker_env_set",
    "Create or update environment variables. Each variable is one node call, so large batches take minutes.",
    {
      container_name: containerName,
      variables: z.array(
        z.object({
          key: z.string().min(1).describe("Variable name, such as NODE_ENV."),
          value: z.string().describe("Value."),
        }),
      ),
    },
    async (input) => {
      const variables: Record<string, string> = {};
      for (const entry of input.variables) variables[entry.key] = entry.value;
      const data = await callApi(
        key(),
        "env_set",
        { server_name: input.container_name, variables },
        "POST",
      );
      return { container_name: input.container_name, data };
    },
  );

  addTool(
    server,
    "shulker_env_delete",
    "Delete environment variables from a container by name.",
    {
      container_name: containerName,
      keys: z.array(z.string().min(1).describe("A variable name to delete.")),
    },
    async (input) => runContainerAction(key(), input, "env_delete"),
  );

  // --------------------------------------------------------------- startup
  addTool(
    server,
    "shulker_startup_get",
    "Read the container's startup configuration.",
    { container_name: containerName },
    async (input) => runContainerAction(key(), input, "startup_get", "GET"),
  );

  addTool(
    server,
    "shulker_startup_set",
    'Set how the container starts: "default" (image defaults), "script" (runs a script file) or "custom" (wrapper command).',
    {
      container_name: containerName,
      type: z.string().describe('"default", "script" or "custom".'),
      command: z.string().optional().describe("For custom: the command to run."),
      script_path: z
        .string()
        .optional()
        .describe("For script: path inside the container, such as /startup.sh."),
      apply: z.boolean().optional().describe("Apply immediately."),
    },
    async (input) =>
      runContainerAction(key(), input, "startup_set", "POST", { command: "command" }),
  );

  // ----------------------------------------------------------------- ports
  addTool(
    server,
    "shulker_ports_list",
    "List forwarded ports with host ports and addresses, plus port limits and the published URL.",
    { container_name: containerName },
    async (input) => runContainerAction(key(), input, "ports_list", "GET"),
  );

  addTool(
    server,
    "shulker_ports_add",
    "Forward a container port. This recreates the container to apply the mapping, so batch port changes before starting workloads.",
    {
      container_name: containerName,
      container_port: z.number().describe("Port the app listens on inside the container."),
      protocol: z.string().optional().describe('"tcp" (default) or "udp".'),
    },
    async (input) => runContainerAction(key(), input, "ports_add"),
  );

  addTool(
    server,
    "shulker_ports_remove",
    "Remove a forwarded port by its host port. Also recreates the container.",
    {
      container_name: containerName,
      host_port: z.number().describe("Host port currently mapped, from shulker_ports_list."),
    },
    async (input) => runContainerAction(key(), input, "ports_remove"),
  );

  addTool(
    server,
    "shulker_ports_publish",
    "Publish the container at https://<name>-devspace-app.shulker.in.",
    {
      container_name: containerName,
      container_port: z
        .number()
        .optional()
        .describe("Container port whose forwarding should receive the URL."),
      host_port: z.number().optional().describe("Host port to point the URL at directly."),
      replace: z.boolean().optional().describe("Override an existing published URL."),
    },
    async (input) => {
      const apiKey = key();
      let hostPort = input.host_port;
      if (hostPort === undefined && input.container_port !== undefined) {
        const listing = await callApi(
          apiKey,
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
        apiKey,
        "ports_publish",
        { server_name: input.container_name, host_port: hostPort, replace: input.replace },
        "POST",
      );
      return {
        container_name: input.container_name,
        url: textOf(pick(data, ["url"])) ?? `https://${input.container_name}-devspace-app.shulker.in`,
        data,
      };
    },
  );

  // ------------------------------------------------------------- templates
  addTool(
    server,
    "shulker_templates_list",
    "Browse Shulker's public DevSpace templates that can be applied to a container.",
    {
      search: z.string().optional().describe("Optional name filter."),
      limit: z.number().optional().describe("Optional page size."),
    },
    async (input) => {
      const data = await callApi(
        key(),
        "templates_list",
        { search: input.search, limit: input.limit },
        "GET",
      );
      return {
        count: pick(data, ["count"]) ?? null,
        templates: entries(data, "templates"),
      };
    },
  );

  addTool(
    server,
    "shulker_template_apply",
    "Apply a template to a container, overwriting files. Set confirm to the container name.",
    {
      container_name: containerName,
      template_id: z.string().min(1).describe("Template id from shulker_templates_list."),
      confirm: z.string().min(1).describe("Must equal container_name exactly."),
    },
    async (input) => {
      if (input.confirm !== input.container_name) {
        throw new Error(`confirm must equal container_name exactly ("${input.container_name}").`);
      }
      return runContainerAction(key(), input, "template_apply");
    },
  );

  // ---------------------------------------------------------------- deploy
  addTool(
    server,
    "shulker_plans",
    "Available plans with prices and resources, regions and node load, and the Purple Wallet balance a deploy needs.",
    {},
    async () => ({ data: await callApi(key(), "plans", {}, "GET") }),
  );

  addTool(
    server,
    "shulker_create",
    "Deploy a new container. This charges your Purple Wallet in INR and needs at least ₹87; the free plan allows one container. Pass an idempotency_key so a retry cannot charge twice.",
    {
      server_name: z
        .string()
        .min(3)
        .max(40)
        .describe(
          "3–40 characters: lowercase letters, digits, - and _, starting with a letter or digit.",
        ),
      plan: z.string().optional().describe("Plan key from shulker_plans, such as pro. Default essential."),
      image: z.string().optional().describe("Docker image, such as python:3.12-slim. Default ubuntu:22.04."),
      tenure: z.string().optional().describe('"monthly" (default) or "quarterly".'),
      idempotency_key: z
        .string()
        .optional()
        .describe("1–64 characters of A–Z a–z 0–9 _ -. Reusing it returns the original transaction."),
      node: z.string().optional().describe("Optional exact node name."),
      region: z.string().optional().describe("Optional region, such as eu-west."),
    },
    async (input) => {
      if (!/^[a-z0-9][a-z0-9_-]{2,39}$/.test(input.server_name)) {
        throw new Error(
          "server_name must be 3–40 characters of lowercase letters, digits, - and _, starting with a letter or digit.",
        );
      }
      const data = await callApi(
        key(),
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
      return { data };
    },
  );
}