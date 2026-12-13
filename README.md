# Shulker DevSpace Sandbox

A [Rakazo Executor](https://executor.sh) app that wraps the **Shulker DevSpace API** as
MCP tools, so an agent can manage DevSpace containers as sandboxes.

Every tool talks to `https://shulker.in/api/devspace-v1.0/?action=<action>` with the
user's own `X-API-Key`. The key is held by Executor as a scoped secret and is sent
only to `shulker.in`.

## Dynamic registry, no hardcoded containers

Containers are never named in this source. The provider declares `cardinality: "many"`
in `user` scope, so:

- **add a sandbox** — connect another Shulker API key, or create a container in Shulker
- **remove a sandbox** — disconnect the key, or delete the container in Shulker

`shulker_list_sandboxes` is therefore always the live truth. When several keys are
connected and a tool is called without `account`, the app finds the key that actually
owns the named container.

## Tools

### Meta
| Tool | Action | Purpose |
| --- | --- | --- |
| `shulker_whoami` | `whoami` | User, key permissions, rate limit |
| `shulker_actions` | `actions` | Every action the API exposes |
| `shulker_plans` | `plans` | Available plans and prices |

### Containers
| Tool | Action | Purpose |
| --- | --- | --- |
| `shulker_list_sandboxes` | `list` | All containers: name, status, cpu, ram, ip |
| `shulker_view` | `view` | Container details |
| `shulker_info` | `info` | Live runtime info |
| `shulker_create` | `create` | Deploy a container (wallet charge applies) |
| `shulker_delete` | `delete` | Permanently delete a container |

### Lifecycle & diagnostics
| Tool | Action |
| --- | --- |
| `shulker_start` | `start` |
| `shulker_stop` | `stop` |
| `shulker_restart` | `restart` |
| `shulker_reinstall` | `reinstall` |
| `shulker_logs` | `logs` |
| `shulker_templates_list` | `templates_list` |
| `shulker_template_apply` | `template_apply` |

### Files
| Tool | Action |
| --- | --- |
| `shulker_files_list` | `files_list` |
| `shulker_files_read` | `files_read` |
| `shulker_files_write` | `files_write` |
| `shulker_files_create` | `files_create` |
| `shulker_files_rename` | `files_rename` |
| `shulker_files_delete` | `files_delete` |
| `shulker_files_upload` | `files_upload` |
| `shulker_files_download` | `files_download` |

### Execution
| Tool | Action | Purpose |
| --- | --- | --- |
| `shulker_exec` | `exec` | Run a command, return combined output |
| `shulker_exec_start` | `exec_start` | Start a background process |
| `shulker_exec_poll` | `exec_poll` | Poll its output |
| `shulker_exec_input` | `exec_input` | Send stdin to it |
| `shulker_exec_signal` | `exec_signal` | Signal it |
| `shulker_exec_stream` | `exec_stream` | Stream output over SSE |

Shulker returns one combined `output` — stdout and stderr are not separated, and no
an `exit_code` field is returned. It reflects only the final command in a `;`-separated script, so a mid-script failure still reports `0` — gate steps with `&&` or `set -e` when that matters.

### Configuration
| Tool | Action |
| --- | --- |
| `shulker_env_list` | `env_list` |
| `shulker_env_set` | `env_set` |
| `shulker_env_delete` | `env_delete` |
| `shulker_startup_get` | `startup_get` |
| `shulker_startup_set` | `startup_set` |

### Network ports
| Tool | Action | Purpose |
| --- | --- | --- |
| `shulker_ports_list` | `ports_list` | List forwarded ports |
| `shulker_ports_add` | `ports_add` | Create a port forward |
| `shulker_ports_publish` | `ports_publish` | Publish to `https://<name>-devspace-app.shulker.in` |
| `shulker_ports_remove` | `ports_remove` | Remove a forward |

## Known quirks of the upstream API

1. `list` can report `status: "Offline"` for a running container. `info` is the live
   truth — trust it, or call `shulker_exec`.
2. A container can enter a *paused* state where every exec fails with
   `Container … is paused`. `shulker_restart` clears it.
3. `list` returns `ip: null` while the container is reachable.

## Development

```bash
npm install
npx tsc --noEmit --strict --target es2022 --module esnext \
  --moduleResolution bundler --skipLibCheck index.ts
```

## Connecting an account

Create an API key at <https://shulker.in/panel/dashboard> with the permissions the tools
you intend to use require:

- Container access: `list`, `view`, `create`, `delete`
- Lifecycle: `start`, `stop`, `restart`, `reinstall`, `logs`, `info`, `templates.read`
- Files: `list`, `read`, `write`, `create`, `upload`, `download`, `rename`, `delete`
- Execution: `exec`, `exec.stream`, `env.read`, `env.write`, `env.delete`,
  `startup.read`, `startup.write`
- Network ports: `read`, `write`, `delete`

Then link it in Executor. The key is stored encrypted and never written into source.
