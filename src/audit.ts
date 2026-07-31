import { readFile } from "node:fs/promises";
import path from "node:path";

import { discoverProject } from "./discovery.js";
import {
  extractJsonMcpServers,
  extractTomlMcpServers,
  type ExtractedMcpServer,
} from "./mcp.js";
import {
  parseFrontmatterDocument,
  parseJsonDocument,
  parseTomlDocument,
} from "./parsers.js";
import { inspectMarkdownReferences } from "./references.js";
import {
  CLIENTS,
  type AuditReport,
  type Client,
  type Finding,
  type McpServer,
  type SourceFile,
} from "./types.js";
import {
  compareFindings,
  compareText,
  isRecord,
  isScopeActive,
  makeFinding,
  sanitizeText,
  scopeDepth,
} from "./utils.js";

interface CodexLayer {
  source: SourceFile;
  text: string;
  document: Record<string, unknown>;
}

interface ClaudeProjectSettings {
  complete: boolean;
  excludes: string[];
  disabledMcpServers: Set<string>;
}

export async function auditProject(inputPath = "."): Promise<AuditReport> {
  const discovery = await discoverProject(inputPath);
  const findings: Finding[] = [...discovery.findings];
  const knownPaths = new Set(discovery.files.map((file) => file.path));
  const sources = discovery.files.map((file) =>
    classifySource(file.path, discovery.target),
  );
  const sourceByPath = new Map(sources.map((source) => [source.path, source]));
  const mcpServers: ExtractedMcpServer[] = [];
  const codexLayers: CodexLayer[] = [];
  let complete = discovery.complete;

  const textByPath = new Map<string, string>();
  for (const file of discovery.files) {
    const source = sourceByPath.get(file.path);
    if (source === undefined) {
      continue;
    }

    const text = await readFile(file.absolutePath, "utf8").catch(() => undefined);
    if (text === undefined) {
      complete = false;
      findings.push(
        makeFinding(
          "RT006",
          "error",
          "Unreadable configuration file",
          "Ruletrace could not read this project file.",
          file.path,
          { clients: sourceClients(source) },
        ),
      );
      continue;
    }
    textByPath.set(file.path, text);
  }

  const claudeSettings = readClaudeProjectSettings(
    textByPath,
    findings,
  );
  complete = complete && claudeSettings.complete;
  applyClaudeExclusions(
    sources,
    discovery.root,
    claudeSettings.excludes,
  );
  resolveCodexInstructionStates(
    sources,
    textByPath,
    discovery.target,
  );

  for (const file of discovery.files) {
    const source = sourceByPath.get(file.path);
    const text = textByPath.get(file.path);
    if (source === undefined || text === undefined) {
      continue;
    }
    if (isClaudeSettings(file.path)) {
      continue;
    }

    if (file.path.endsWith("/.codex/config.toml") || file.path === ".codex/config.toml") {
      const parsed = parseTomlDocument(text, file.path, findings);
      if (!parsed.ok) {
        complete = false;
        continue;
      }
      if (!isRecord(parsed.value)) {
        findings.push(invalidRoot(file.path, "codex", "The TOML root must be a table."));
        continue;
      }
      codexLayers.push({ source, text, document: parsed.value });
      inspectCodexHookOverlap(source, parsed.value, knownPaths, findings);
      continue;
    }

    if (file.path === ".mcp.json" || file.path === ".cursor/mcp.json") {
      const parsed = parseJsonDocument(text, file.path, findings);
      if (!parsed.ok) {
        complete = false;
        continue;
      }
      const client: Client = file.path === ".mcp.json" ? "claude" : "cursor";
      const registrations = extractJsonMcpServers(
        parsed.value,
        {
          client,
          file: file.path,
          text,
          scope: "active",
        },
        findings,
      );
      if (client === "claude") {
        for (const registration of registrations) {
          if (claudeSettings.disabledMcpServers.has(registration.name)) {
            registration.enabled = false;
            registration.effective = false;
          }
        }
      }
      mcpServers.push(...registrations);
      continue;
    }

    if (isJsonConfiguration(file.path)) {
      const parsed = parseJsonDocument(text, file.path, findings);
      if (!parsed.ok) {
        complete = false;
        continue;
      }
      if (!isRecord(parsed.value)) {
        findings.push(
          makeFinding(
            "RT004",
            "error",
            "Invalid configuration shape",
            "The JSON root must be an object.",
            file.path,
            { clients: sourceClients(source) },
          ),
        );
      }
      continue;
    }

    if (isRuleFile(file.path)) {
      if (isClaudeRule(file.path) && source.clients.claude === "excluded") {
        continue;
      }
      const parsed = parseFrontmatterDocument(text, file.path, findings);
      if (!parsed.ok) {
        complete = false;
        continue;
      }
      updateRuleState(source, parsed.value.metadata);

      const client: Client = isClaudeRule(file.path) ? "claude" : "cursor";
      const referencesComplete = await inspectMarkdownReferences(
        {
          root: discovery.root,
          absolutePath: file.absolutePath,
          file: file.path,
          text,
          client,
          recurse: client === "claude",
        },
        findings,
      );
      complete = complete && referencesComplete;
      continue;
    }

    if (isClaudeInstruction(file.path)) {
      if (source.clients.claude === "excluded") {
        continue;
      }
      const referencesComplete = await inspectMarkdownReferences(
        {
          root: discovery.root,
          absolutePath: file.absolutePath,
          file: file.path,
          text,
          client: "claude",
          recurse: true,
        },
        findings,
      );
      complete = complete && referencesComplete;
      continue;
    }

    if (file.path === ".cursorrules") {
      findings.push(
        makeFinding(
          "RT301",
          "info",
          "Legacy Cursor rules file",
          "Cursor still reads this file, but .cursor/rules/*.mdc is the current format.",
          file.path,
          { clients: ["cursor"] },
        ),
      );
    }
  }

  addInstructionShadowFindings(sources, discovery.target, findings);
  mcpServers.push(...buildEffectiveCodexMcp(codexLayers, findings));
  addCrossClientMcpDrift(mcpServers, findings);

  sources.sort((left, right) => compareText(left.path, right.path));
  mcpServers.sort(
    (left, right) =>
      compareText(left.name, right.name) ||
      compareText(left.client, right.client) ||
      compareText(left.source, right.source),
  );
  findings.sort(compareFindings);

  const errors = findings.filter((finding) => finding.severity === "error").length;
  const warnings = findings.filter((finding) => finding.severity === "warning").length;
  const info = findings.filter((finding) => finding.severity === "info").length;
  const activeNames = new Set(
    mcpServers
      .filter((server) => server.scope === "active")
      .map((server) => server.name),
  );
  const publicMcpServers: McpServer[] = mcpServers.map(
    ({ signature: _signature, ...server }) => server,
  );

  return {
    schemaVersion: "1",
    root: ".",
    target: discovery.target,
    complete,
    clients: CLIENTS,
    sources,
    mcpServers: publicMcpServers,
    findings,
    summary: {
      sourceCount: sources.length,
      mcpRegistrationCount: mcpServers.length,
      mcpServerCount: activeNames.size,
      errors,
      warnings,
      info,
    },
  };
}

function readClaudeProjectSettings(
  textByPath: ReadonlyMap<string, string>,
  findings: Finding[],
): ClaudeProjectSettings {
  let complete = true;
  const excludes = new Set<string>();
  const disabledMcpServers = new Set<string>();

  for (const file of [
    ".claude/settings.json",
    ".claude/settings.local.json",
  ]) {
    const text = textByPath.get(file);
    if (text === undefined) {
      continue;
    }
    const parsed = parseJsonDocument(text, file, findings);
    if (!parsed.ok) {
      complete = false;
      continue;
    }
    if (!isRecord(parsed.value)) {
      findings.push(
        invalidRoot(file, "claude", "The JSON root must be an object."),
      );
      continue;
    }

    collectStringSetting(
      parsed.value,
      "claudeMdExcludes",
      file,
      excludes,
      findings,
    );
    collectStringSetting(
      parsed.value,
      "disabledMcpjsonServers",
      file,
      disabledMcpServers,
      findings,
    );
  }

  return {
    complete,
    excludes: [...excludes].sort(compareText),
    disabledMcpServers,
  };
}

function collectStringSetting(
  settings: Record<string, unknown>,
  key: string,
  file: string,
  output: Set<string>,
  findings: Finding[],
): void {
  const value = settings[key];
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    findings.push(
      makeFinding(
        "RT004",
        "error",
        "Invalid Claude setting",
        `${key} must be an array of strings.`,
        file,
        { clients: ["claude"] },
      ),
    );
    return;
  }
  for (const item of value) {
    output.add(item);
  }
}

function applyClaudeExclusions(
  sources: SourceFile[],
  root: string,
  patterns: string[],
): void {
  if (patterns.length === 0) {
    return;
  }
  for (const source of sources) {
    if (
      source.kind !== "instructions" ||
      source.clients.claude === undefined
    ) {
      continue;
    }
    const absolutePath = path.resolve(root, ...source.path.split("/"));
    if (patterns.some((pattern) => matchesGlob(absolutePath, pattern))) {
      source.clients.claude = "excluded";
    }
  }
}

function matchesGlob(absolutePath: string, pattern: string): boolean {
  try {
    if (path.matchesGlob(absolutePath, pattern)) {
      return true;
    }
    const windowsSeparator = String.fromCharCode(92);
    return path.posix.matchesGlob(
      absolutePath.replaceAll(windowsSeparator, "/"),
      pattern.replaceAll(windowsSeparator, "/"),
    );
  } catch {
    return false;
  }
}

function resolveCodexInstructionStates(
  sources: SourceFile[],
  textByPath: ReadonlyMap<string, string>,
  target: string,
): void {
  const groups = new Map<string, SourceFile[]>();
  for (const source of sources) {
    const name = path.posix.basename(source.path);
    if (name !== "AGENTS.md" && name !== "AGENTS.override.md") {
      continue;
    }
    const current = groups.get(source.scope) ?? [];
    current.push(source);
    groups.set(source.scope, current);
  }

  for (const [scope, candidates] of groups) {
    const base = candidates.find(
      (source) => path.posix.basename(source.path) === "AGENTS.md",
    );
    const override = candidates.find(
      (source) => path.posix.basename(source.path) === "AGENTS.override.md",
    );
    const baseHasContent =
      base !== undefined && (textByPath.get(base.path) ?? "").trim() !== "";
    const overrideHasContent =
      override !== undefined &&
      (textByPath.get(override.path) ?? "").trim() !== "";
    const selected = overrideHasContent ? override : baseHasContent ? base : undefined;

    for (const source of candidates) {
      const hasContent = (textByPath.get(source.path) ?? "").trim() !== "";
      if (!hasContent) {
        source.clients.codex = "ignored";
      } else if (source === selected) {
        source.clients.codex = isScopeActive(scope, target)
          ? "active"
          : "conditional";
      } else {
        source.clients.codex = "shadowed";
      }
    }
  }
}

function classifySource(
  file: string,
  target: string,
): SourceFile {
  const name = path.posix.basename(file);
  if (name === "AGENTS.md" || name === "AGENTS.override.md") {
    const scope = normalizeScope(path.posix.dirname(file));
    const clients: SourceFile["clients"] = {};
    const active = isScopeActive(scope, target);
    if (name === "AGENTS.override.md") {
      clients.codex = active ? "active" : "conditional";
    } else {
      clients.codex = active ? "active" : "conditional";
      clients.cursor = active ? "active" : "conditional";
    }
    return { path: file, kind: "instructions", clients, scope };
  }

  if (isClaudeRule(file)) {
    const scope = scopeBefore(file, ".claude");
    return {
      path: file,
      kind: "instructions",
      clients: {
        claude: isScopeActive(scope, target) ? "active" : "conditional",
      },
      scope,
    };
  }

  if (name === "CLAUDE.md" || name === "CLAUDE.local.md") {
    const scope = scopeForClaudeInstruction(file);
    const clients: SourceFile["clients"] = {
      claude: isScopeActive(scope, target) ? "active" : "conditional",
    };
    if (file === "CLAUDE.md") {
      clients.cursor = "active";
    }
    return { path: file, kind: "instructions", clients, scope };
  }

  if (isCursorRule(file)) {
    const scope = scopeBefore(file, ".cursor");
    return {
      path: file,
      kind: "instructions",
      clients: { cursor: isScopeActive(scope, target) ? "active" : "conditional" },
      scope,
    };
  }

  if (file === ".cursorrules") {
    return {
      path: file,
      kind: "instructions",
      clients: { cursor: "legacy" },
      scope: ".",
      note: "deprecated",
    };
  }

  if (file.endsWith("/.codex/config.toml") || file === ".codex/config.toml") {
    const scope = scopeBefore(file, ".codex");
    return {
      path: file,
      kind: "config",
      clients: { codex: isScopeActive(scope, target) ? "active" : "conditional" },
      scope,
    };
  }

  if (file.endsWith("/.codex/hooks.json") || file === ".codex/hooks.json") {
    const scope = scopeBefore(file, ".codex");
    return {
      path: file,
      kind: "hooks",
      clients: { codex: isScopeActive(scope, target) ? "active" : "conditional" },
      scope,
    };
  }

  if (file === ".mcp.json") {
    return {
      path: file,
      kind: "mcp",
      clients: { claude: "active" },
      scope: ".",
    };
  }
  if (file === ".cursor/mcp.json") {
    return {
      path: file,
      kind: "mcp",
      clients: { cursor: "active" },
      scope: ".",
    };
  }
  if (file.startsWith(".claude/")) {
    return {
      path: file,
      kind: file.includes("hooks") ? "hooks" : "settings",
      clients: { claude: "active" },
      scope: ".",
    };
  }
  if (file.startsWith(".cursor/")) {
    return {
      path: file,
      kind: file.includes("hooks") ? "hooks" : "settings",
      clients: { cursor: "active" },
      scope: ".",
    };
  }

  return {
    path: file,
    kind: "config",
    clients: {},
    scope: ".",
  };
}

function updateRuleState(
  source: SourceFile,
  metadata: {
    description?: string;
    globs?: string[];
    paths?: string[];
    alwaysApply?: boolean;
  },
): void {
  if (source.clients.claude !== undefined) {
    if (source.clients.claude === "active" && (metadata.paths?.length ?? 0) > 0) {
      source.clients.claude = "conditional";
    }
    return;
  }

  const scopeActive = source.scope === "." || source.clients.cursor !== "conditional";
  if (!scopeActive) {
    source.clients.cursor = "conditional";
  } else if (metadata.alwaysApply === true) {
    source.clients.cursor = "active";
  } else if ((metadata.globs?.length ?? 0) > 0) {
    source.clients.cursor = "conditional";
  } else if ((metadata.description?.trim().length ?? 0) > 0) {
    source.clients.cursor = "available";
  } else {
    source.clients.cursor = "manual";
  }
}

function buildEffectiveCodexMcp(
  layers: CodexLayer[],
  findings: Finding[],
): ExtractedMcpServer[] {
  const activeLayers = layers
    .filter((layer) => layer.source.clients.codex === "active")
    .sort(
      (left, right) =>
        scopeDepth(left.source.scope) - scopeDepth(right.source.scope) ||
        compareText(left.source.path, right.source.path),
    );
  if (activeLayers.length === 0) {
    return [];
  }

  let merged: Record<string, unknown> = {};
  const sourcesByServer = new Map<string, string[]>();
  const textBySource = new Map<string, string>();

  for (const layer of activeLayers) {
    merged = deepMerge(merged, layer.document);
    textBySource.set(layer.source.path, layer.text);
    const rawServers = layer.document["mcp_servers"];
    if (!isRecord(rawServers)) {
      continue;
    }
    for (const name of Object.keys(rawServers).sort()) {
      const current = sourcesByServer.get(name) ?? [];
      current.push(layer.source.path);
      sourcesByServer.set(name, current);
    }
  }

  for (const [name, sourcePaths] of [...sourcesByServer].sort(([left], [right]) =>
    compareText(left, right),
  )) {
    if (sourcePaths.length < 2) {
      continue;
    }
    const winner = sourcePaths.at(-1) ?? sourcePaths[0] ?? ".codex/config.toml";
    findings.push(
      makeFinding(
        "RT203",
        "warning",
        "Codex MCP registration spans config layers",
        `MCP server "${sanitizeText(name)}" is defined in multiple Codex layers; closer keys take precedence.`,
        winner,
        {
          clients: ["codex"],
          related: sourcePaths.slice(0, -1),
        },
      ),
    );
  }

  const mergedServers = merged["mcp_servers"];
  if (!isRecord(mergedServers)) {
    return [];
  }

  const registrations: ExtractedMcpServer[] = [];
  for (const [name, entry] of Object.entries(mergedServers).sort(([left], [right]) =>
    compareText(left, right),
  )) {
    const sourcePaths = sourcesByServer.get(name) ?? [];
    const winner = sourcePaths.at(-1) ?? activeLayers.at(-1)?.source.path;
    if (winner === undefined) {
      continue;
    }
    const extracted = extractTomlMcpServers(
      { mcp_servers: { [name]: entry } },
      {
        client: "codex",
        file: winner,
        text: textBySource.get(winner) ?? "",
        scope: "active",
      },
      findings,
    );
    registrations.push(...extracted);
  }

  return registrations;
}

function deepMerge(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
): Record<string, unknown> {
  const result = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(base)) {
    result[key] = value;
  }
  for (const [key, value] of Object.entries(overlay)) {
    const existing = result[key];
    result[key] =
      isRecord(existing) && isRecord(value)
        ? deepMerge(existing, value)
        : value;
  }
  return result;
}

function addCrossClientMcpDrift(
  registrations: ExtractedMcpServer[],
  findings: Finding[],
): void {
  const groups = new Map<string, ExtractedMcpServer[]>();
  for (const registration of registrations) {
    if (registration.scope !== "active") {
      continue;
    }
    const current = groups.get(registration.name) ?? [];
    current.push(registration);
    groups.set(registration.name, current);
  }

  for (const [name, servers] of [...groups].sort(([left], [right]) =>
    compareText(left, right),
  )) {
    const clients = new Set(servers.map((server) => server.client));
    const signatures = new Set(servers.map((server) => server.signature));
    const enabledStates = new Set(servers.map((server) => server.enabled));
    if (
      clients.size < 2 ||
      (signatures.size < 2 && enabledStates.size < 2)
    ) {
      continue;
    }

    servers.sort(
      (left, right) =>
        compareText(left.client, right.client) ||
        compareText(left.source, right.source),
    );
    const primary = servers[0];
    if (primary === undefined) {
      continue;
    }

    findings.push(
      makeFinding(
        "RT202",
        "warning",
        "MCP registration differs across clients",
        driftMessage(name, servers),
        primary.source,
        {
          ...(primary.line === undefined ? {} : { line: primary.line }),
          clients: servers.map((server) => server.client),
          related: servers.slice(1).map((server) => server.source),
        },
      ),
    );
  }
}

function driftMessage(name: string, servers: ExtractedMcpServer[]): string {
  const enabledStates = new Set(servers.map((server) => server.enabled));
  if (enabledStates.size > 1) {
    return `MCP server "${sanitizeText(name)}" is enabled for some clients and disabled for others.`;
  }
  const transports = new Set(servers.map((server) => server.transport));
  if (transports.size > 1) {
    return `MCP server "${sanitizeText(name)}" uses different transports across clients.`;
  }
  const endpoints = new Set(servers.map((server) => server.endpoint));
  if (endpoints.size > 1) {
    return `MCP server "${sanitizeText(name)}" uses different endpoints across clients.`;
  }
  return `MCP server "${sanitizeText(name)}" has different arguments or non-secret connection fields across clients.`;
}

function addInstructionShadowFindings(
  sources: SourceFile[],
  target: string,
  findings: Finding[],
): void {
  for (const source of sources) {
    if (
      source.clients.codex !== "shadowed" ||
      !isScopeActive(source.scope, target)
    ) {
      continue;
    }
    findings.push(
      makeFinding(
        "RT201",
        "warning",
        "Codex instruction file is shadowed",
        "AGENTS.override.md is selected instead of AGENTS.md in this directory.",
        source.path,
        {
          clients: ["codex"],
          related: [joinScope(source.scope, "AGENTS.override.md")],
        },
      ),
    );
  }
}

function inspectCodexHookOverlap(
  source: SourceFile,
  document: Record<string, unknown>,
  knownPaths: ReadonlySet<string>,
  findings: Finding[],
): void {
  if (
    source.clients.codex !== "active" ||
    document["hooks"] === undefined
  ) {
    return;
  }
  const hooksPath = joinScope(source.scope, ".codex/hooks.json");
  if (!knownPaths.has(hooksPath)) {
    return;
  }
  findings.push(
    makeFinding(
      "RT204",
      "warning",
      "Codex loads two hook sources",
      "This layer defines inline hooks and hooks.json; Codex loads both.",
      source.path,
      { clients: ["codex"], related: [hooksPath] },
    ),
  );
}

function invalidRoot(file: string, client: Client, message: string): Finding {
  return makeFinding(
    "RT004",
    "error",
    "Invalid configuration shape",
    message,
    file,
    { clients: [client] },
  );
}

function sourceClients(source: SourceFile): Client[] {
  return CLIENTS.filter((client) => source.clients[client] !== undefined);
}

function isJsonConfiguration(file: string): boolean {
  return file.endsWith(".json");
}

function isClaudeSettings(file: string): boolean {
  return (
    file === ".claude/settings.json" ||
    file === ".claude/settings.local.json"
  );
}

function isRuleFile(file: string): boolean {
  return isClaudeRule(file) || isCursorRule(file);
}

function isClaudeRule(file: string): boolean {
  const parts = file.split("/");
  const index = parts.indexOf(".claude");
  return index !== -1 && parts[index + 1] === "rules" && file.endsWith(".md");
}

function isCursorRule(file: string): boolean {
  const parts = file.split("/");
  const index = parts.indexOf(".cursor");
  return index !== -1 && parts[index + 1] === "rules" && file.endsWith(".mdc");
}

function isClaudeInstruction(file: string): boolean {
  const name = path.posix.basename(file);
  return name === "CLAUDE.md" || name === "CLAUDE.local.md";
}

function scopeForClaudeInstruction(file: string): string {
  const parts = file.split("/");
  const claudeIndex = parts.lastIndexOf(".claude");
  if (claudeIndex !== -1 && parts[claudeIndex + 1] === "CLAUDE.md") {
    return normalizeScope(parts.slice(0, claudeIndex).join("/"));
  }
  return normalizeScope(path.posix.dirname(file));
}

function scopeBefore(file: string, marker: string): string {
  const parts = file.split("/");
  const index = parts.lastIndexOf(marker);
  return normalizeScope(parts.slice(0, index).join("/"));
}

function normalizeScope(scope: string): string {
  return scope === "" ? "." : scope;
}

function joinScope(scope: string, file: string): string {
  return scope === "." ? file : `${scope}/${file}`;
}
