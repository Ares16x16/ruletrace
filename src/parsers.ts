import { parse as parseToml } from "smol-toml";

import type { Finding } from "./types.js";
import { makeFinding } from "./utils.js";

export type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false };

export interface Frontmatter {
  description?: string;
  globs?: string[];
  paths?: string[];
  alwaysApply?: boolean;
}

export interface FrontmatterResult {
  metadata: Frontmatter;
  body: string;
  bodyStartLine: number;
}

export function parseJsonDocument(
  text: string,
  file: string,
  findings: Finding[],
): ParseResult<unknown> {
  try {
    return { ok: true, value: JSON.parse(stripByteOrderMark(text)) as unknown };
  } catch (error) {
    const line = safeErrorLine(error, text);
    findings.push(
      makeFinding(
        "RT001",
        "error",
        "Invalid JSON",
        "The file could not be parsed as JSON.",
        file,
        line === undefined ? {} : { line },
      ),
    );
    return { ok: false };
  }
}

export function parseTomlDocument(
  text: string,
  file: string,
  findings: Finding[],
): ParseResult<unknown> {
  try {
    return { ok: true, value: parseToml(stripByteOrderMark(text)) as unknown };
  } catch (error) {
    const line = safeErrorLine(error, text);
    findings.push(
      makeFinding(
        "RT002",
        "error",
        "Invalid TOML",
        "The file could not be parsed as TOML.",
        file,
        line === undefined ? {} : { line },
      ),
    );
    return { ok: false };
  }
}

export function parseFrontmatterDocument(
  text: string,
  file: string,
  findings: Finding[],
): ParseResult<FrontmatterResult> {
  const normalized = stripByteOrderMark(text);
  const lines = normalized.split(/\r?\n/u);
  if (lines[0]?.trim() !== "---") {
    return {
      ok: true,
      value: { metadata: {}, body: normalized, bodyStartLine: 1 },
    };
  }

  const closingIndex = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  if (closingIndex === -1) {
    findings.push(
      makeFinding(
        "RT003",
        "error",
        "Unclosed frontmatter",
        "The metadata block starts with --- but has no closing delimiter.",
        file,
        { line: 1 },
      ),
    );
    return { ok: false };
  }

  const metadata: Frontmatter = {};
  const metadataLines = lines.slice(1, closingIndex);
  for (let index = 0; index < metadataLines.length; index += 1) {
    const rawLine = metadataLines[index] ?? "";
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    if (/^\s/u.test(rawLine)) {
      continue;
    }

    const match = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/u.exec(trimmed);
    if (match === null) {
      continue;
    }

    const key = match[1] ?? "";
    const rawValue = match[2] ?? "";
    if (key === "alwaysApply") {
      const booleanValue = /^(true|false)(?:\s+#.*)?$/iu.exec(rawValue);
      if (booleanValue === null) {
        findings.push(
          makeFinding(
            "RT003",
            "error",
            "Invalid frontmatter",
            "alwaysApply must be true or false.",
            file,
            { line: index + 2 },
          ),
        );
        return { ok: false };
      }
      metadata.alwaysApply = booleanValue[1]?.toLowerCase() === "true";
      continue;
    }

    if (key === "description") {
      metadata.description = unquote(rawValue);
      continue;
    }

    if (key === "globs" || key === "paths") {
      const values: string[] = [];
      if (rawValue !== "") {
        values.push(...parseInlineList(rawValue));
      } else {
        while (index + 1 < metadataLines.length) {
          const nextLine = metadataLines[index + 1] ?? "";
          const item = /^\s*-\s+(.+?)\s*$/u.exec(nextLine);
          if (item === null) {
            break;
          }
          values.push(unquote(item[1] ?? ""));
          index += 1;
        }
      }

      if (key === "globs") {
        metadata.globs = values;
      } else {
        metadata.paths = values;
      }
    }
  }

  return {
    ok: true,
    value: {
      metadata,
      body: lines.slice(closingIndex + 1).join("\n"),
      bodyStartLine: closingIndex + 2,
    },
  };
}

export function stripByteOrderMark(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function parseInlineList(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const content = trimmed.slice(1, -1);
    if (content.trim() === "") {
      return [];
    }
    return content
      .split(",")
      .map((item) => unquote(item.trim()))
      .filter(Boolean);
  }

  return [unquote(trimmed)].filter(Boolean);
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function safeErrorLine(error: unknown, text: string): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }

  for (const property of ["line", "lineNumber"] as const) {
    const value = Reflect.get(error, property);
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
      return value;
    }
  }

  const message = Reflect.get(error, "message");
  if (typeof message !== "string") {
    return undefined;
  }

  const explicitLine = /\bline\s+(\d+)\b/iu.exec(message);
  if (explicitLine?.[1] !== undefined) {
    return Number(explicitLine[1]);
  }

  const position = /\bposition\s+(\d+)\b/iu.exec(message);
  if (position?.[1] !== undefined) {
    const offset = Number(position[1]);
    return text.slice(0, offset).split(/\r?\n/u).length;
  }

  return undefined;
}
