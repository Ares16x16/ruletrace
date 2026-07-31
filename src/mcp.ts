import path from "node:path";

import type {
  Client,
  Finding,
  McpServer,
  McpTransport,
} from "./types.js";
import {
  compareText,
  isRecord,
  lineOf,
  makeFinding,
  sanitizeText,
  stableHash,
} from "./utils.js";

export interface ExtractedMcpServer extends McpServer {
  signature: string;
}

interface ExtractOptions {
  client: Client;
  file: string;
  text: string;
  scope: "active" | "conditional";
}

const ENVIRONMENT_REFERENCE =
  /^(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%|\$env:[A-Za-z_][A-Za-z0-9_]*)$/u;
const SENSITIVE_FLAG =
  /^--?(?:api[-_]?key|authorization|cookie|credential|password|private[-_]?key|secret|token)$/iu;

export function extractJsonMcpServers(
  document: unknown,
  options: ExtractOptions,
  findings: Finding[],
): ExtractedMcpServer[] {
  if (!isRecord(document)) {
    findings.push(invalidShape(options, "The JSON root must be an object."));
    return [];
  }

  const servers = document["mcpServers"];
  if (servers === undefined) {
    return [];
  }
  if (!isRecord(servers)) {
    findings.push(invalidShape(options, "mcpServers must be an object."));
    return [];
  }

  return extractEntries(servers, options, findings, "json");
}

export function extractTomlMcpServers(
  document: unknown,
  options: ExtractOptions,
  findings: Finding[],
): ExtractedMcpServer[] {
  if (!isRecord(document)) {
    findings.push(invalidShape(options, "The TOML root must be a table."));
    return [];
  }

  const servers = document["mcp_servers"];
  if (servers === undefined) {
    return [];
  }
  if (!isRecord(servers)) {
    findings.push(invalidShape(options, "mcp_servers must be a table."));
    return [];
  }

  return extractEntries(servers, options, findings, "toml");
}

function extractEntries(
  servers: Record<string, unknown>,
  options: ExtractOptions,
  findings: Finding[],
  format: "json" | "toml",
): ExtractedMcpServer[] {
  const registrations: ExtractedMcpServer[] = [];

  for (const [name, rawEntry] of Object.entries(servers).sort(([left], [right]) =>
    compareText(left, right),
  )) {
    const line =
      format === "json"
        ? lineOf(options.text, JSON.stringify(name))
        : findTomlServerLine(options.text, name);

    if (!isRecord(rawEntry)) {
      findings.push(
        makeFinding(
          "RT004",
          "error",
          "Invalid MCP registration",
          `MCP server "${sanitizeText(name)}" must be an object or table.`,
          options.file,
          {
            ...(line === undefined ? {} : { line }),
            clients: [options.client],
          },
        ),
      );
      continue;
    }

    const command = rawEntry["command"];
    const url = rawEntry["url"];
    const type = rawEntry["type"];
    const enabled =
      options.client === "codex" ? rawEntry["enabled"] : undefined;
    if (type !== undefined && typeof type !== "string") {
      findings.push(
        invalidEntry(options, name, "has a non-string type.", line),
      );
      continue;
    }
    if (command !== undefined && typeof command !== "string") {
      findings.push(
        invalidEntry(options, name, "has a non-string command.", line),
      );
      continue;
    }
    if (url !== undefined && typeof url !== "string") {
      findings.push(
        invalidEntry(options, name, "has a non-string URL.", line),
      );
      continue;
    }
    if (enabled !== undefined && typeof enabled !== "boolean") {
      findings.push(
        invalidEntry(options, name, "has a non-boolean enabled value.", line),
      );
      continue;
    }

    const argsValue = rawEntry["args"];
    const args =
      argsValue === undefined
        ? []
        : Array.isArray(argsValue) && argsValue.every((item) => typeof item === "string")
          ? (argsValue as string[])
          : undefined;
    if (args === undefined) {
      findings.push(
        invalidEntry(options, name, "must use a string array for args.", line),
      );
      continue;
    }
    if (command === undefined && url === undefined) {
      findings.push(
        invalidEntry(options, name, "has neither a command nor a URL.", line),
      );
      continue;
    }
    if (command !== undefined && url !== undefined) {
      findings.push(
        makeFinding(
          "RT004",
          "error",
          "Ambiguous MCP registration",
          `MCP server "${sanitizeText(name)}" defines both a command and a URL.`,
          options.file,
          {
            ...(line === undefined ? {} : { line }),
            clients: [options.client],
          },
        ),
      );
      continue;
    }

    const transport = determineTransport(type, command, url);
    if (url !== undefined && options.client === "claude" && type === undefined) {
      findings.push(
        makeFinding(
          "RT004",
          "error",
          "Claude remote transport is missing",
          `MCP server "${sanitizeText(name)}" needs an explicit remote type.`,
          options.file,
          {
            ...(line === undefined ? {} : { line }),
            clients: [options.client],
          },
        ),
      );
    }

    const normalizedSignature = {
      transport,
      command: command === undefined ? undefined : normalizeCommand(command),
      args: args.map(normalizeArgument),
      url: url === undefined ? undefined : normalizeUrl(url),
      cwd:
        typeof rawEntry["cwd"] === "string"
          ? normalizeCommand(rawEntry["cwd"])
          : undefined,
      env: describeValueMap(rawEntry["env"]),
      envVars: describeStringList(rawEntry["env_vars"]),
      headers: combineValueMaps(
        rawEntry["headers"],
        rawEntry["http_headers"],
        rawEntry["env_http_headers"],
      ),
      auth: describeValueMap(rawEntry["auth"]),
      bearerTokenEnvironment:
        typeof rawEntry["bearer_token_env_var"] === "string"
          ? "configured"
          : undefined,
      required:
        typeof rawEntry["required"] === "boolean"
          ? rawEntry["required"]
          : undefined,
    };

    const registration: ExtractedMcpServer = {
      client: options.client,
      name: sanitizeText(name),
      source: options.file,
      transport,
      endpoint:
        command !== undefined ? displayCommand(command) : displayUrl(url ?? ""),
      signature: stableHash(normalizedSignature),
      enabled: enabled !== false,
      effective: options.scope === "active" && enabled !== false,
      scope: options.scope,
    };
    if (args.length > 0) {
      registration.argumentCount = args.length;
    }
    if (line !== undefined) {
      registration.line = line;
    }
    registrations.push(registration);
  }

  return registrations;
}

function invalidShape(options: ExtractOptions, message: string): Finding {
  return makeFinding(
    "RT004",
    "error",
    "Invalid configuration shape",
    message,
    options.file,
    { clients: [options.client] },
  );
}

function invalidEntry(
  options: ExtractOptions,
  name: string,
  problem: string,
  line: number | undefined,
): Finding {
  return makeFinding(
    "RT004",
    "error",
    "Invalid MCP registration",
    `MCP server "${sanitizeText(name)}" ${problem}`,
    options.file,
    {
      ...(line === undefined ? {} : { line }),
      clients: [options.client],
    },
  );
}

function determineTransport(
  type: string | undefined,
  command: string | undefined,
  url: string | undefined,
): McpTransport {
  if (command !== undefined) {
    return "stdio";
  }
  const normalizedType = type?.toLowerCase();
  if (normalizedType === "sse") {
    return "sse";
  }
  if (normalizedType === "ws" || normalizedType === "websocket") {
    return "ws";
  }
  if (
    normalizedType === "http" ||
    normalizedType === "streamable-http" ||
    url !== undefined
  ) {
    return "http";
  }
  return "unknown";
}

function displayCommand(command: string): string {
  if (ENVIRONMENT_REFERENCE.test(command)) {
    return "<environment>";
  }

  const normalized = command.replaceAll("\\", "/");
  const absolute =
    path.posix.isAbsolute(normalized) || path.win32.isAbsolute(command);
  const display = absolute ? path.posix.basename(normalized) : normalized;

  if (!/^[A-Za-z0-9_@./+-]+$/u.test(display) || display.length > 80) {
    return "<configured command>";
  }
  return display;
}

function displayUrl(value: string): string {
  try {
    const parsed = new URL(value);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname === "/" ? "/" : "/<path>"}`;
  } catch {
    return "<configured URL>";
  }
}

function normalizeCommand(command: string): string {
  if (ENVIRONMENT_REFERENCE.test(command)) {
    return "<environment>";
  }
  const normalized = command.replaceAll("\\", "/");
  if (path.posix.isAbsolute(normalized) || path.win32.isAbsolute(command)) {
    return `<absolute>/${path.posix.basename(normalized)}`;
  }
  return normalizeArgument(normalized, 0, [normalized]);
}

function normalizeArgument(value: string, index: number, all: string[]): string {
  const previous = index > 0 ? all[index - 1] : undefined;
  if (previous !== undefined && SENSITIVE_FLAG.test(previous)) {
    return "<redacted>";
  }

  const assignment = /^(--?[^=]+)=(.*)$/u.exec(value);
  if (assignment !== null && SENSITIVE_FLAG.test(assignment[1] ?? "")) {
    return `${assignment[1]}=<redacted>`;
  }
  if (ENVIRONMENT_REFERENCE.test(value)) {
    return "<environment>";
  }
  if (/^Bearer\s+/iu.test(value) || /-----BEGIN [A-Z ]+PRIVATE KEY-----/u.test(value)) {
    return "<redacted>";
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|KEY)=/iu.test(value)) {
    return `${value.split("=", 1)[0]}=<redacted>`;
  }
  if (/^https?:\/\//iu.test(value)) {
    return normalizeUrl(value);
  }
  if (value.length > 160) {
    return "<long value>";
  }
  return sanitizeText(value);
}

function normalizeUrl(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "<configured URL>";
  }
}

function describeValueMap(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => {
        const rawValue = value[key];
        return [
          sanitizeText(key),
          typeof rawValue === "string" && ENVIRONMENT_REFERENCE.test(rawValue)
            ? "environment"
            : "configured",
        ];
      }),
  );
}

function combineValueMaps(...values: unknown[]): Record<string, string> | undefined {
  const entries = values
    .map(describeValueMap)
    .filter((value): value is Record<string, string> => value !== undefined)
    .flatMap((value) => Object.entries(value));
  return entries.length === 0
    ? undefined
    : Object.fromEntries(entries.sort(([left], [right]) => compareText(left, right)));
}

function describeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    return undefined;
  }
  return value.map((item) => sanitizeText(item)).sort(compareText);
}

function findTomlServerLine(text: string, name: string): number | undefined {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(
    `^\\s*\\[\\s*mcp_servers\\.(?:${escapedName}|"${escapedName}"|'${escapedName}')\\s*\\]`,
    "mu",
  );
  const match = pattern.exec(text);
  return match === null ? undefined : text.slice(0, match.index).split(/\r?\n/u).length;
}
