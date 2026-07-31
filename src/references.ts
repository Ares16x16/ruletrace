import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";

import type { Client, Finding } from "./types.js";
import { isInside, makeFinding, toRepoPath } from "./utils.js";

interface Reference {
  value: string;
  line: number;
}

interface ReferenceOptions {
  root: string;
  absolutePath: string;
  file: string;
  text: string;
  client: Client;
  recurse: boolean;
}

export async function inspectMarkdownReferences(
  options: ReferenceOptions,
  findings: Finding[],
): Promise<boolean> {
  const visited = new Set<string>();
  return inspectFile(options.absolutePath, options.file, options.text, 0);

  async function inspectFile(
    absolutePath: string,
    file: string,
    text: string,
    depth: number,
  ): Promise<boolean> {
    if (options.recurse && depth >= 4) {
      return true;
    }

    const identity = await realpath(absolutePath).catch(() => absolutePath);
    if (visited.has(identity)) {
      return true;
    }
    visited.add(identity);

    let complete = true;
    for (const reference of findMarkdownReferences(text)) {
      if (isExternalReference(reference.value)) {
        findings.push(
          makeFinding(
            "RT102",
            "info",
            "External reference not inspected",
            "This @ reference is outside Ruletrace's project-local scope.",
            file,
            { line: reference.line, clients: [options.client] },
          ),
        );
        continue;
      }

      const withoutAnchor = reference.value.split("#", 1)[0] ?? reference.value;
      const resolvedPath = path.resolve(path.dirname(absolutePath), withoutAnchor);
      if (!isInside(options.root, resolvedPath)) {
        findings.push(
          makeFinding(
            "RT102",
            "info",
            "External reference not inspected",
            "This @ reference resolves outside Ruletrace's project-local scope.",
            file,
            { line: reference.line, clients: [options.client] },
          ),
        );
        continue;
      }

      const referencedStats = await stat(resolvedPath).catch(() => undefined);
      if (referencedStats === undefined || !referencedStats.isFile()) {
        findings.push(
          makeFinding(
            "RT101",
            "error",
            "Missing local reference",
            "A local @ reference does not resolve to a file.",
            file,
            { line: reference.line, clients: [options.client] },
          ),
        );
        continue;
      }

      const realPath = await realpath(resolvedPath).catch(() => undefined);
      if (realPath === undefined || !isInside(options.root, realPath)) {
        findings.push(
          makeFinding(
            "RT102",
            "info",
            "External reference not inspected",
            "This @ reference points outside Ruletrace's project-local scope.",
            file,
            { line: reference.line, clients: [options.client] },
          ),
        );
        continue;
      }

      if (!options.recurse) {
        continue;
      }

      const importedText = await readFile(realPath, "utf8").catch(() => undefined);
      if (importedText === undefined) {
        complete = false;
        findings.push(
          makeFinding(
            "RT006",
            "error",
            "Unreadable referenced file",
            "Ruletrace could not read a referenced project file.",
            toRepoPath(path.relative(options.root, resolvedPath)),
            { clients: [options.client] },
          ),
        );
        continue;
      }

      const nestedComplete = await inspectFile(
        realPath,
        toRepoPath(path.relative(options.root, resolvedPath)),
        importedText,
        depth + 1,
      );
      complete = complete && nestedComplete;
    }

    return complete;
  }
}

export function findMarkdownReferences(text: string): Reference[] {
  const lines = text.replaceAll("\r\n", "\n").split("\n");
  const references: Reference[] = [];
  let fence: { marker: string; width: number } | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const fenceMatch = /^\s*(```+|~~~+)/u.exec(line);
    if (fenceMatch !== null) {
      const delimiter = fenceMatch[1] ?? "";
      const marker = delimiter[0] ?? "";
      if (fence === undefined) {
        fence = { marker, width: delimiter.length };
      } else if (fence.marker === marker && delimiter.length >= fence.width) {
        fence = undefined;
      }
      continue;
    }
    if (fence !== undefined) {
      continue;
    }

    const searchableLine = maskInlineCode(line);
    const expression =
      /(^|[\s([{"'])@((?:\.{1,2}[\\/]|[\\/]|~[\\/])?[A-Za-z0-9_][A-Za-z0-9_.\\/#[\]-]*)/gu;
    for (const match of searchableLine.matchAll(expression)) {
      const value = trimReference(match[2] ?? "");
      if (value === "") {
        continue;
      }
      references.push({ value, line: index + 1 });
    }
  }

  return references;
}

function maskInlineCode(line: string): string {
  let result = line;
  let cursor = 0;
  while (cursor < result.length) {
    const opening = result.indexOf("`", cursor);
    if (opening === -1) {
      break;
    }

    let width = 1;
    while (result[opening + width] === "`") {
      width += 1;
    }
    const delimiter = "`".repeat(width);
    const closing = result.indexOf(delimiter, opening + width);
    if (closing === -1) {
      break;
    }

    const end = closing + width;
    result = `${result.slice(0, opening)}${" ".repeat(end - opening)}${result.slice(end)}`;
    cursor = end;
  }
  return result;
}

function trimReference(value: string): string {
  return value.replace(/[),.;:'"]+$/u, "");
}

function isExternalReference(value: string): boolean {
  return (
    value.startsWith("~/") ||
    value.startsWith("/") ||
    value.startsWith("\\\\") ||
    /^[A-Za-z]:[\\/]/u.test(value)
  );
}
