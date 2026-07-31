import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import {
  auditProject,
  renderHumanReport,
  selectExitCode,
} from "../dist/index.js";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const cliPath = path.join(repositoryRoot, "dist", "cli.js");

async function fixture(files = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "ruletrace tests-"));
  await mkdir(path.join(root, ".git"));
  for (const [relativePath, contents] of Object.entries(files)) {
    const absolutePath = path.join(root, ...relativePath.split("/"));
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, contents, "utf8");
  }
  return root;
}

async function withFixture(files, callback) {
  const root = await fixture(files);
  try {
    await callback(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function findingIds(report) {
  return report.findings.map((finding) => finding.id);
}

test("an empty repository produces a complete, neutral report", async () => {
  await withFixture({}, async (root) => {
    const report = await auditProject(root);

    assert.equal(report.complete, true);
    assert.equal(report.summary.sourceCount, 0);
    assert.deepEqual(report.findings, []);
    assert.equal(selectExitCode(report, false), 0);
    assert.match(renderHumanReport(report), /No supported project configuration found\./);
  });
});

test("instruction discovery explains client coverage and Codex shadowing", async () => {
  await withFixture(
    {
      "AGENTS.md": "Shared instructions\n",
      "AGENTS.override.md": "Codex override\n",
      "CLAUDE.md": "@AGENTS.md\n@..cache/rules.md\n",
      "..cache/rules.md": "Local rules\n",
      ".claude/rules/api.md": [
        "---",
        "paths:",
        '  - "src/api/**/*.ts"',
        "---",
        "API rules",
        "",
      ].join("\n"),
      ".cursor/rules/base.mdc": [
        "---",
        "description: Base project rules",
        "alwaysApply: true",
        "---",
        "See @../../docs/template.md",
        "",
      ].join("\n"),
      ".cursor/rules/extended.mdc": [
        "---",
        "custom:",
        "  alwaysApply: not-a-top-level-value",
        "description: |",
        "  A multiline description.",
        "alwaysApply: false # documented choice",
        "---",
        "Extended rules",
        "",
      ].join("\n"),
      "docs/template.md": "Template\n",
      "nested/AGENTS.md": "Nested instructions\n",
      "node_modules/example/AGENTS.md": "Must be ignored\n",
    },
    async (root) => {
      const report = await auditProject(root);
      const byPath = new Map(report.sources.map((source) => [source.path, source]));

      assert.equal(byPath.get("AGENTS.md")?.clients.codex, "shadowed");
      assert.equal(byPath.get("AGENTS.md")?.clients.cursor, "active");
      assert.equal(byPath.get("AGENTS.override.md")?.clients.codex, "active");
      assert.equal(byPath.get("CLAUDE.md")?.clients.claude, "active");
      assert.equal(byPath.get("CLAUDE.md")?.clients.cursor, "active");
      assert.equal(byPath.get(".claude/rules/api.md")?.clients.claude, "conditional");
      assert.equal(byPath.get(".cursor/rules/base.mdc")?.clients.cursor, "active");
      assert.equal(byPath.get(".cursor/rules/extended.mdc")?.clients.cursor, "available");
      assert.equal(byPath.get("nested/AGENTS.md")?.clients.codex, "conditional");
      assert.equal(byPath.has("node_modules/example/AGENTS.md"), false);
      assert.ok(findingIds(report).includes("RT201"));
      assert.equal(findingIds(report).includes("RT101"), false);
      assert.equal(findingIds(report).includes("RT102"), false);
      assert.equal(report.summary.errors, 0);
    },
  );
});

test("MCP drift is a warning unless strict mode is enabled", async () => {
  const pinned = "@example/server@1.0.0";
  await withFixture(
    {
      ".codex/config.toml": [
        "[mcp_servers.docs]",
        'command = "npx"',
        `args = ["-y", "${pinned}"]`,
        "",
      ].join("\n"),
      ".mcp.json": JSON.stringify({
        mcpServers: {
          docs: { command: "npx", args: ["-y", pinned] },
        },
      }),
      ".cursor/mcp.json": JSON.stringify({
        mcpServers: {
          docs: { command: "npx", args: ["-y", "@example/server@latest"] },
        },
      }),
    },
    async (root) => {
      const report = await auditProject(root);

      assert.ok(findingIds(report).includes("RT202"));
      assert.equal(report.summary.mcpRegistrationCount, 3);
      assert.equal(report.summary.mcpServerCount, 1);
      assert.equal(selectExitCode(report, false), 0);
      assert.equal(selectExitCode(report, true), 1);
      assert.equal(JSON.stringify(report).includes(pinned), false);
    },
  );
});

test("only Codex applies an enabled field inside an MCP registration", async () => {
  await withFixture(
    {
      ".codex/config.toml": [
        "[mcp_servers.docs]",
        'command = "docs-server"',
        "enabled = false",
        "",
      ].join("\n"),
      ".mcp.json": JSON.stringify({
        mcpServers: {
          docs: { command: "docs-server", enabled: false },
        },
      }),
      ".cursor/mcp.json": JSON.stringify({
        mcpServers: {
          docs: { command: "docs-server", enabled: false },
        },
      }),
    },
    async (root) => {
      const report = await auditProject(root);
      const byClient = new Map(
        report.mcpServers.map((server) => [server.client, server]),
      );

      assert.equal(byClient.get("codex")?.enabled, false);
      assert.equal(byClient.get("claude")?.enabled, true);
      assert.equal(byClient.get("cursor")?.enabled, true);
      assert.ok(findingIds(report).includes("RT202"));
    },
  );
});

test("a malformed file cannot suppress valid sibling configuration", async () => {
  await withFixture(
    {
      ".cursor/mcp.json": '{"mcpServers": {',
      ".mcp.json": JSON.stringify({
        mcpServers: {
          valid: { command: "node", args: ["server.js"] },
        },
      }),
    },
    async (root) => {
      const report = await auditProject(root);

      assert.equal(report.complete, false);
      assert.ok(findingIds(report).includes("RT001"));
      assert.ok(report.mcpServers.some((server) => server.name === "valid"));
      assert.equal(selectExitCode(report, false), 2);
    },
  );
});

test("Claude imports are checked recursively and fenced examples are ignored", async () => {
  await withFixture(
    {
      "CLAUDE.md": [
        "Read @docs/one.md",
        "Read @docs/extensionless-missing",
        "Read @Makefile",
        "",
      ].join("\n"),
      "docs/one.md": [
        "Read @missing.md",
        "",
        "```text",
        "@ignored.md",
        "```",
        "Literal `@inline.md` example.",
        "",
        "````text",
        "@also-ignored.md",
        "```",
        "@still-ignored.md",
        "````",
        "",
      ].join("\n"),
    },
    async (root) => {
      const report = await auditProject(root);
      const missing = report.findings.filter((finding) => finding.id === "RT101");

      assert.equal(missing.length, 3);
      assert.deepEqual(
        missing.map((finding) => finding.file),
        ["CLAUDE.md", "CLAUDE.md", "docs/one.md"],
      );
      assert.equal(selectExitCode(report, false), 1);
    },
  );
});

test("Claude imports stop at the documented four-hop limit", async () => {
  await withFixture(
    {
      "CLAUDE.md": "@imports/one.md\n",
      "imports/one.md": "@two.md\n",
      "imports/two.md": "@three.md\n",
      "imports/three.md": "@four.md\n",
      "imports/four.md": "@not-loaded.md\n",
    },
    async (root) => {
      const report = await auditProject(root);

      assert.equal(findingIds(report).includes("RT101"), false);
      assert.equal(report.complete, true);
    },
  );
});

test("report data is redacted before human or JSON formatting", async () => {
  const sentinels = [
    "token-sentinel-4v9k2n7p",
    "password-sentinel-8m3q6x1z",
    "header-sentinel-7c2j5w9r",
  ];
  await withFixture(
    {
      ".mcp.json": JSON.stringify({
        mcpServers: {
          local: {
            command: "npx",
            args: ["-y", "@example/server@1.0.0", "--token", sentinels[0]],
            env: { PASSWORD: sentinels[1] },
          },
          remote: {
            type: "http",
            url: `https://user:${sentinels[1]}@example.com/hooks/${sentinels[2]}?token=${sentinels[0]}`,
            headers: { Authorization: `Bearer ${sentinels[2]}` },
          },
        },
      }),
    },
    async (root) => {
      const report = await auditProject(root);
      const combined = `${JSON.stringify(report)}\n${renderHumanReport(report)}`;

      for (const sentinel of sentinels) {
        assert.equal(combined.includes(sentinel), false);
      }
      assert.match(combined, /https:\/\/example\.com\/<path>/);
      assert.equal(combined.includes("user:"), false);
      assert.equal(combined.includes("?token="), false);
    },
  );
});

test("hostile MCP names remain ordinary keys", async () => {
  await withFixture(
    {
      ".mcp.json": [
        "{",
        '  "mcpServers": {',
        '    "__proto__": { "command": "one" },',
        '    "constructor": { "command": "two" },',
        '    "toString": { "command": "three" }',
        "  }",
        "}",
      ].join("\n"),
    },
    async (root) => {
      const report = await auditProject(root);

      assert.deepEqual(
        report.mcpServers.map((server) => server.name),
        ["__proto__", "constructor", "toString"],
      );
      assert.equal(report.summary.errors, 0);
    },
  );
});

test("Codex config preserves object-like MCP names across merging", async () => {
  await withFixture(
    {
      ".codex/config.toml": [
        '[mcp_servers."__proto__"]',
        'command = "one"',
        "",
        '[mcp_servers."constructor"]',
        'command = "two"',
        "",
        '[mcp_servers."toString"]',
        'command = "three"',
        "",
      ].join("\n"),
    },
    async (root) => {
      const report = await auditProject(root);

      assert.deepEqual(
        report.mcpServers.map((server) => server.name),
        ["__proto__", "constructor", "toString"],
      );
      assert.equal(report.summary.errors, 0);
    },
  );
});

test("Codex config layers merge by key for the selected target", async () => {
  await withFixture(
    {
      ".codex/config.toml": [
        "[mcp_servers.docs]",
        'command = "npx"',
        'args = ["-y", "@example/server@1.0.0"]',
        "enabled = true",
        "",
      ].join("\n"),
      "packages/api/.codex/config.toml": [
        "[mcp_servers.docs]",
        "enabled = false",
        "",
      ].join("\n"),
    },
    async (root) => {
      const target = path.join(root, "packages", "api");
      const report = await auditProject(target);
      const server = report.mcpServers.find((entry) => entry.name === "docs");

      assert.equal(server?.source, "packages/api/.codex/config.toml");
      assert.equal(server?.endpoint, "npx");
      assert.equal(server?.enabled, false);
      assert.equal(server?.effective, false);
      assert.match(renderHumanReport(report), /docs\s+disabled/);
      assert.ok(findingIds(report).includes("RT203"));
      assert.equal(report.summary.errors, 0);
    },
  );
});

test("empty Codex overrides are ignored and inactive scopes do not warn", async () => {
  await withFixture(
    {
      "AGENTS.md": "Root instructions\n",
      "AGENTS.override.md": "  \n",
      "nested/AGENTS.md": "Nested instructions\n",
      "nested/AGENTS.override.md": "Nested override\n",
    },
    async (root) => {
      const rootReport = await auditProject(root);
      const rootSources = new Map(
        rootReport.sources.map((source) => [source.path, source]),
      );

      assert.equal(rootSources.get("AGENTS.md")?.clients.codex, "active");
      assert.equal(
        rootSources.get("AGENTS.override.md")?.clients.codex,
        "ignored",
      );
      assert.equal(
        rootSources.get("nested/AGENTS.md")?.clients.codex,
        "shadowed",
      );
      assert.equal(
        rootSources.get("nested/AGENTS.override.md")?.clients.codex,
        "conditional",
      );
      assert.equal(findingIds(rootReport).includes("RT201"), false);
      assert.equal(selectExitCode(rootReport, true), 0);

      const nestedReport = await auditProject(path.join(root, "nested"));
      const shadowFindings = nestedReport.findings.filter(
        (finding) => finding.id === "RT201",
      );

      assert.equal(shadowFindings.length, 1);
      assert.equal(shadowFindings[0]?.file, "nested/AGENTS.md");
      assert.equal(selectExitCode(nestedReport, true), 1);
    },
  );
});

test("Claude exclusions and disabled project MCP servers affect the report", async () => {
  await withFixture(
    {
      ".claude/settings.json": JSON.stringify({
        claudeMdExcludes: ["**/ignored/**/CLAUDE.md"],
        disabledMcpjsonServers: ["blocked"],
      }),
      ".mcp.json": JSON.stringify({
        mcpServers: {
          allowed: { command: "allowed-server" },
          blocked: { command: "blocked-server" },
        },
      }),
      ".codex/config.toml": [
        "[mcp_servers.blocked]",
        'command = "blocked-server"',
        "enabled = false",
        "",
      ].join("\n"),
      "packages/ignored/CLAUDE.md": "@missing.md\n",
    },
    async (root) => {
      const report = await auditProject(root);
      const excluded = report.sources.find(
        (source) => source.path === "packages/ignored/CLAUDE.md",
      );
      const allowed = report.mcpServers.find(
        (server) => server.name === "allowed",
      );
      const blocked = report.mcpServers.find(
        (server) => server.name === "blocked",
      );

      assert.equal(excluded?.clients.claude, "excluded");
      assert.equal(findingIds(report).includes("RT101"), false);
      assert.equal(allowed?.effective, true);
      assert.equal(blocked?.enabled, false);
      assert.equal(blocked?.effective, false);
      assert.equal(report.summary.mcpServerCount, 2);
      assert.equal("signature" in (blocked ?? {}), false);
      assert.match(renderHumanReport(report), /blocked\s+.*disabled/);
      assert.equal(findingIds(report).includes("RT202"), false);
      assert.equal(report.complete, true);
    },
  );
});

test("reports are deterministic", async () => {
  await withFixture(
    {
      "CLAUDE.md": "Project instructions\n",
      ".mcp.json": JSON.stringify({
        mcpServers: {
          zebra: { command: "zebra" },
          alpha: { command: "alpha" },
        },
      }),
    },
    async (root) => {
      const first = await auditProject(root);
      const second = await auditProject(root);

      assert.deepEqual(second, first);
      assert.equal(JSON.stringify(first).includes(root), false);
    },
  );
});

test("the packaged CLI returns JSON and stable exit codes", async () => {
  await withFixture(
    {
      ".mcp.json": JSON.stringify({
        mcpServers: {
          docs: { command: "node", args: ["server.js"] },
        },
      }),
    },
    async (root) => {
      const result = spawnSync(process.execPath, [cliPath, root, "--json"], {
        encoding: "utf8",
      });

      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      const report = JSON.parse(result.stdout);
      assert.equal(report.schemaVersion, "1");
      assert.equal(report.summary.mcpServerCount, 1);
    },
  );

  const missing = spawnSync(process.execPath, [cliPath, "does-not-exist"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /existing directory/);
});

test(".gitignore excludes local and generated state without hiding shared configs", async () => {
  const contents = await readFile(path.join(repositoryRoot, ".gitignore"), "utf8");

  for (const expected of [
    "node_modules/",
    "dist/",
    "coverage/",
    ".env.*",
    "CLAUDE.local.md",
    ".claude/settings.local.json",
  ]) {
    assert.match(contents, new RegExp(escapeRegExp(expected)));
  }
  for (const shared of ["package-lock.json", ".cursor/", ".codex/"]) {
    assert.equal(
      contents.split(/\r?\n/u).some((line) => line.trim() === shared),
      false,
    );
  }
});

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
