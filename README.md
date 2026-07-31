# Ruletrace

Map the repository rules and MCP configuration visible to Codex, Claude Code, and Cursor.

Claude Code, Codex, and Cursor can read different files from the same repository. Ruletrace maps those project-local inputs, explains documented overrides, and reports configuration drift without starting an agent or an MCP server.

Ruletrace is intentionally narrow. It is a configuration inspector, not a security scanner or a semantic rule analyzer.

## Quick start

The npm package is not published yet. Install from GitHub:

```sh
git clone https://github.com/Ares16x16/ruletrace.git
cd ruletrace
npm install
npm run build
node dist/cli.js .
```

Ruletrace requires Node.js 22.5 or newer.

Use a subdirectory to see the configuration that applies when a client starts there:

```sh
node dist/cli.js packages/api
```

Typical output:

```text
Ruletrace
Project: .
Target: .

Sources (3)
Path                  Kind    Codex   Claude  Cursor
.codex/config.toml    config  active  -       -
.cursor/mcp.json      mcp     -       -       active
.mcp.json             mcp     -       active  -

MCP servers (1)
Name  Codex               Claude              Cursor
docs  stdio: npx, 2 args  stdio: npx, 2 args  stdio: npx, 2 args

Scan complete: 0 errors 1 warning 0 info

Findings (1)
RT202 warning MCP registration differs across clients [Claude, Codex, Cursor]
  .mcp.json:1
  MCP server "docs" has different arguments or non-secret connection fields across clients.
  Related: .codex/config.toml, .cursor/mcp.json

Read-only: no configured commands were executed and no network requests were made.
```

## What it checks

- Invalid JSON in supported settings, hook, and MCP files
- Invalid TOML in Codex project configuration
- Unclosed frontmatter and invalid values for supported rule metadata
- Missing local `@file` references, including Claude imports through the documented four-hop limit
- `AGENTS.md` files shadowed by `AGENTS.override.md`
- Codex MCP names defined across multiple project config layers
- MCP registrations with the same name but different transports, endpoints, arguments, or non-secret connection fields
- Legacy `.cursorrules` files

Findings have stable IDs. Wording may improve between releases, so scripts should match `id`, `severity`, and `file` rather than complete messages.

## Supported project files

Supported inputs are tied to the vendor documentation linked below.

| Client | Inputs |
| --- | --- |
| Codex | `AGENTS.md`, `AGENTS.override.md`, nested `.codex/config.toml`, nested `.codex/hooks.json` |
| Claude Code | `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules/**/*.md`, `.claude/settings.json`, `.claude/settings.local.json`, `.mcp.json` |
| Cursor | Root `AGENTS.md` and `CLAUDE.md`, nested `AGENTS.md`, nested `.cursor/rules/**/*.mdc`, `.cursorrules`, `.cursor/mcp.json`, `.cursor/hooks.json`, `.cursor/cli.json`, `.cursor/permissions.json`, `.cursor/sandbox.json` |

Ruletrace models Codex's root-to-working-directory config layers and instruction override selection. It models Claude's instruction scopes and recursive imports. Cursor MDC metadata support covers `description`, `globs`, and `alwaysApply`; the full YAML language is not validated.

`effective` means a registration is selected by project-local precedence and is not explicitly disabled by project settings. User approval, repository trust, and higher-priority managed or user configuration are outside the scan boundary.

Format references:

- [Codex project configuration](https://learn.chatgpt.com/docs/config-file/config-advanced)
- [Codex AGENTS.md lookup](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- [Codex MCP configuration](https://learn.chatgpt.com/docs/extend/mcp)
- [Claude Code instructions](https://code.claude.com/docs/en/memory)
- [Claude Code settings](https://code.claude.com/docs/en/settings)
- [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp)
- [Cursor rules](https://docs.cursor.com/context/rules)
- [Cursor MCP configuration](https://docs.cursor.com/context/model-context-protocol)

Agent formats change. A file being listed here means Ruletrace understands the documented project-local shape described above; it does not mean every field is semantically validated.

## Safety and privacy boundary

Ruletrace:

- reads only files inside the detected project root;
- does not read user, managed, or team-level configuration;
- does not execute commands, hooks, or MCP servers;
- does not connect to the network;
- removes environment and header values before report objects are created;
- omits MCP argument values from output and compares normalized values only in memory;
- strips URL user information, queries, and fragments;
- uses repository-relative source paths.

Recognized configuration-file symlinks are read only when their real target stays inside the project. Other directory symlinks are not traversed.

## JSON output

```sh
node dist/cli.js . --json
```

The top-level `schemaVersion` is currently `"1"`. Reports include:

- `complete`: whether every recognized source could be parsed and read
- `target`: the working directory relative to the project root
- `sources`: recognized files and their per-client load state
- `mcpServers`: redacted project registrations and enabled/effective state
- `findings`: stable IDs, severity, relative location, clients, and related sources
- `summary`: source, MCP, and finding counts

Arrays are sorted so identical inputs produce identical JSON.

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Scan completed; warnings do not fail the default mode |
| `1` | A broken reference or invalid shape was found, or `--strict` promoted a warning |
| `2` | The scan was incomplete, a source could not be parsed, or the command line was invalid |

Use `--strict` in CI when cross-client drift and shadowing should fail the job:

```sh
node dist/cli.js . --strict
```

## Non-goals

Ruletrace does not:

- decide whether instructions agree semantically;
- assess permissions, vulnerabilities, prompt injection, or malware;
- assign a safety or risk score;
- modify configuration;
- model home-directory, organization, team, plugin, or command-line overrides;
- claim to reproduce a running client's internal context exactly;
- resolve arbitrary executable lookup or client-specific command working directories.

JSON inputs are parsed strictly: comments and trailing commas are errors, and duplicate object keys follow the runtime parser's last-value behavior.

## Development

```sh
npm run check
npm test
npm run test:package
```

Tests cover Windows-safe paths, precedence, recursive references, malformed sibling files, redaction, deterministic ordering, exit codes, and package startup.

MIT licensed.
