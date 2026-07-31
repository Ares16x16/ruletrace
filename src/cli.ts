#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import { auditProject } from "./audit.js";
import {
  renderHumanReport,
  renderJsonReport,
  selectExitCode,
} from "./output.js";

const HELP = `Usage: ruletrace [path] [options]

Trace repository-local rules and MCP configuration for Codex, Claude Code,
and Cursor.

Options:
  --json       Print the versioned JSON report
  --strict     Exit 1 when drift or shadowing warnings are present
  -h, --help   Show this help
  -v, --version
               Show the version

Exit codes:
  0  Complete scan with no failing findings
  1  Broken references, invalid shapes, or strict-mode warnings
  2  Incomplete scan or command-line error
`;

interface CliResult {
  exitCode: 0 | 1 | 2;
  stdout: string;
  stderr: string;
}

export async function runCli(arguments_: string[]): Promise<CliResult> {
  let parsed;
  try {
    parsed = parseArgs({
      args: arguments_,
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: "boolean" },
        strict: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
      },
    });
  } catch {
    return {
      exitCode: 2,
      stdout: "",
      stderr: "ruletrace: invalid arguments\nRun ruletrace --help for usage.\n",
    };
  }

  if (parsed.values.help === true) {
    return { exitCode: 0, stdout: HELP, stderr: "" };
  }
  if (parsed.values.version === true) {
    const version = await readPackageVersion();
    return { exitCode: 0, stdout: `${version}\n`, stderr: "" };
  }
  if (parsed.positionals.length > 1) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: "ruletrace: expected at most one path\n",
    };
  }

  const target = parsed.positionals[0] ?? ".";
  try {
    const report = await auditProject(target);
    const json = parsed.values.json === true;
    const strict = parsed.values.strict === true;
    return {
      exitCode: selectExitCode(report, strict),
      stdout: json ? renderJsonReport(report) : renderHumanReport(report),
      stderr: "",
    };
  } catch (error) {
    const message =
      error instanceof Error && error.message === "TARGET_NOT_DIRECTORY"
        ? "target must be an existing directory"
        : "could not inspect the target";
    return {
      exitCode: 2,
      stdout: "",
      stderr: `ruletrace: ${message}\n`,
    };
  }
}

async function readPackageVersion(): Promise<string> {
  try {
    const value = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as unknown;
    if (typeof value === "object" && value !== null) {
      const version = Reflect.get(value, "version");
      if (typeof version === "string") {
        return version;
      }
    }
  } catch {
    // The manifest is present in supported source and package layouts.
  }
  return "unknown";
}

const result = await runCli(process.argv.slice(2));
if (result.stdout !== "") {
  process.stdout.write(result.stdout);
}
if (result.stderr !== "") {
  process.stderr.write(result.stderr);
}
process.exitCode = result.exitCode;
