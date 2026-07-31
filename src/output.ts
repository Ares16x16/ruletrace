import type {
  AuditReport,
  Client,
  Finding,
  McpServer,
} from "./types.js";
import { compareText } from "./utils.js";

const CLIENT_LABELS: Record<Client, string> = {
  codex: "Codex",
  claude: "Claude",
  cursor: "Cursor",
};

export function renderHumanReport(report: AuditReport): string {
  const lines: string[] = [
    "Ruletrace",
    `Project: ${report.root}`,
    `Target: ${report.target}`,
    "",
  ];

  if (report.sources.length === 0) {
    lines.push("No supported project configuration found.");
  } else {
    lines.push(`Sources (${report.sources.length})`);
    lines.push(
      renderTable(
        ["Path", "Kind", "Codex", "Claude", "Cursor"],
        report.sources.map((source) => [
          source.path,
          source.kind,
          source.clients.codex ?? "-",
          source.clients.claude ?? "-",
          source.clients.cursor ?? "-",
        ]),
      ),
    );
  }

  const activeServers = report.mcpServers.filter(
    (server) => server.scope === "active",
  );
  if (activeServers.length > 0) {
    lines.push("", `MCP servers (${report.summary.mcpServerCount})`);
    lines.push(renderMcpTable(activeServers));
  }

  lines.push("", renderSummary(report));
  if (report.findings.length === 0) {
    lines.push("No findings.");
  } else {
    lines.push("", `Findings (${report.findings.length})`);
    for (const finding of report.findings) {
      lines.push(...renderFinding(finding));
    }
  }

  lines.push(
    "",
    "Read-only: no configured commands were executed and no network requests were made.",
  );
  return `${lines.join("\n")}\n`;
}

export function renderJsonReport(report: AuditReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function selectExitCode(report: AuditReport, strict: boolean): 0 | 1 | 2 {
  if (!report.complete) {
    return 2;
  }
  if (report.summary.errors > 0) {
    return 1;
  }
  if (strict && report.summary.warnings > 0) {
    return 1;
  }
  return 0;
}

function renderMcpTable(servers: McpServer[]): string {
  const byName = new Map<string, Map<Client, McpServer>>();
  for (const server of servers) {
    const byClient = byName.get(server.name) ?? new Map<Client, McpServer>();
    byClient.set(server.client, server);
    byName.set(server.name, byClient);
  }

  const rows = [...byName]
    .sort(([left], [right]) => compareText(left, right))
    .map(([name, byClient]) => [
      name,
      displayServer(byClient.get("codex")),
      displayServer(byClient.get("claude")),
      displayServer(byClient.get("cursor")),
    ]);

  return renderTable(["Name", "Codex", "Claude", "Cursor"], rows);
}

function displayServer(server: McpServer | undefined): string {
  if (server === undefined) {
    return "-";
  }
  if (!server.enabled) {
    return "disabled";
  }
  const argumentsLabel =
    server.argumentCount === undefined ? "" : `, ${server.argumentCount} args`;
  return `${server.transport}: ${server.endpoint}${argumentsLabel}`;
}

function renderSummary(report: AuditReport): string {
  const { errors, warnings, info } = report.summary;
  const completeness = report.complete ? "complete" : "incomplete";
  return [
    `Scan ${completeness}:`,
    plural(errors, "error"),
    plural(warnings, "warning"),
    `${info} info`,
  ].join(" ");
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function renderFinding(finding: Finding): string[] {
  const location = `${finding.file}${finding.line === undefined ? "" : `:${finding.line}`}`;
  const clients =
    finding.clients === undefined
      ? ""
      : ` [${finding.clients.map((client) => CLIENT_LABELS[client]).join(", ")}]`;
  const lines = [
    `${finding.id} ${finding.severity} ${finding.title}${clients}`,
    `  ${location}`,
    `  ${finding.message}`,
  ];
  if (finding.related !== undefined && finding.related.length > 0) {
    lines.push(`  Related: ${finding.related.join(", ")}`);
  }
  return lines;
}

function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, index) =>
    Math.max(
      header.length,
      ...rows.map((row) => (row[index] ?? "").length),
    ),
  );

  return [headers, ...rows]
    .map((row) =>
      row
        .map((cell, index) =>
          index === row.length - 1
            ? cell
            : cell.padEnd(widths[index] ?? cell.length),
        )
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}
