import { createHash } from "node:crypto";
import path from "node:path";

import type { Finding, Severity } from "./types.js";

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

export function toRepoPath(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  return normalized === "" ? "." : normalized;
}

export function sanitizeText(value: string): string {
  return value.replace(CONTROL_CHARACTERS, "?");
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

export function isScopeActive(scope: string, target: string): boolean {
  if (scope === ".") {
    return true;
  }

  const relative = path.posix.relative(scope, target);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith("../") &&
      !path.posix.isAbsolute(relative))
  );
}

export function scopeDepth(scope: string): number {
  return scope === "." ? 0 : scope.split("/").length;
}

export function stableHash(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex").slice(0, 12);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }

  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
    return `{${entries.join(",")}}`;
  }

  return JSON.stringify(value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function lineOf(text: string, marker: string): number | undefined {
  const index = text.indexOf(marker);
  if (index === -1) {
    return undefined;
  }

  return text.slice(0, index).split(/\r?\n/u).length;
}

export function makeFinding(
  id: string,
  severity: Severity,
  title: string,
  message: string,
  file: string,
  options: {
    line?: number;
    clients?: Finding["clients"];
    related?: string[];
  } = {},
): Finding {
  const finding: Finding = {
    id,
    severity,
    title,
    message: sanitizeText(message),
    file: sanitizeText(file),
  };

  if (options.line !== undefined) {
    finding.line = options.line;
  }
  if (options.clients !== undefined) {
    finding.clients = [...options.clients].sort();
  }
  if (options.related !== undefined && options.related.length > 0) {
    finding.related = [...options.related].map(sanitizeText).sort();
  }

  return finding;
}

export function compareFindings(left: Finding, right: Finding): number {
  const severityOrder: Record<Severity, number> = {
    error: 0,
    warning: 1,
    info: 2,
  };

  return (
    severityOrder[left.severity] - severityOrder[right.severity] ||
    compareText(left.id, right.id) ||
    compareText(left.file, right.file) ||
    (left.line ?? 0) - (right.line ?? 0) ||
    compareText(left.message, right.message)
  );
}
