export const CLIENTS = ["codex", "claude", "cursor"] as const;

export type Client = (typeof CLIENTS)[number];
export type Severity = "error" | "warning" | "info";
export type SourceKind = "instructions" | "mcp" | "config" | "settings" | "hooks";
export type LoadState =
  | "active"
  | "conditional"
  | "available"
  | "manual"
  | "shadowed"
  | "ignored"
  | "excluded"
  | "legacy";

export interface Finding {
  id: string;
  severity: Severity;
  title: string;
  message: string;
  file: string;
  line?: number;
  clients?: Client[];
  related?: string[];
}

export interface SourceFile {
  path: string;
  kind: SourceKind;
  clients: Partial<Record<Client, LoadState>>;
  scope: string;
  note?: string;
}

export type McpTransport = "stdio" | "http" | "sse" | "ws" | "unknown";

export interface McpServer {
  client: Client;
  name: string;
  source: string;
  transport: McpTransport;
  endpoint: string;
  argumentCount?: number;
  enabled: boolean;
  effective: boolean;
  scope: "active" | "conditional";
  line?: number;
}

export interface AuditSummary {
  sourceCount: number;
  mcpRegistrationCount: number;
  mcpServerCount: number;
  errors: number;
  warnings: number;
  info: number;
}

export interface AuditReport {
  schemaVersion: "1";
  root: ".";
  target: string;
  complete: boolean;
  clients: readonly Client[];
  sources: SourceFile[];
  mcpServers: McpServer[];
  findings: Finding[];
  summary: AuditSummary;
}

export interface DiscoveredFile {
  absolutePath: string;
  path: string;
}
