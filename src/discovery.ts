import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

import type { DiscoveredFile, Finding } from "./types.js";
import { compareText, isInside, makeFinding, toRepoPath } from "./utils.js";

const SKIPPED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".next",
  ".nuxt",
  ".output",
  ".turbo",
  ".venv",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
  "vendor",
]);

export interface DiscoveryResult {
  root: string;
  target: string;
  targetPath: string;
  files: DiscoveredFile[];
  findings: Finding[];
  complete: boolean;
}

export async function discoverProject(inputPath: string): Promise<DiscoveryResult> {
  const requestedTarget = path.resolve(inputPath);
  const targetStats = await stat(requestedTarget).catch(() => undefined);
  if (targetStats === undefined || !targetStats.isDirectory()) {
    throw new Error("TARGET_NOT_DIRECTORY");
  }

  const targetPath = await realpath(requestedTarget);
  const root = await findProjectRoot(targetPath);
  const rootRealPath = await realpath(root);
  const target = toRepoPath(path.relative(rootRealPath, targetPath));
  const findings: Finding[] = [];
  const files: DiscoveredFile[] = [];
  let complete = true;

  async function walk(directory: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      complete = false;
      findings.push(
        makeFinding(
          "RT006",
          "error",
          "Unreadable directory",
          "Ruletrace could not read this directory.",
          toRepoPath(path.relative(rootRealPath, directory)),
        ),
      );
      return;
    }

    entries.sort((left, right) => compareText(left.name, right.name));
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);
      const relativePath = toRepoPath(path.relative(rootRealPath, absolutePath));

      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) {
          await walk(absolutePath);
        }
        continue;
      }

      if (!isRecognized(relativePath)) {
        continue;
      }

      if (entry.isSymbolicLink()) {
        const resolvedPath = await realpath(absolutePath).catch(() => undefined);
        if (resolvedPath === undefined || !isInside(rootRealPath, resolvedPath)) {
          complete = false;
          findings.push(
            makeFinding(
              "RT005",
              "error",
              "Configuration link leaves the project",
              "The linked file was not read because its target is outside the project.",
              relativePath,
            ),
          );
          continue;
        }

        const linkedStats = await lstat(resolvedPath).catch(() => undefined);
        if (linkedStats?.isFile()) {
          files.push({ absolutePath, path: relativePath });
        }
        continue;
      }

      if (entry.isFile()) {
        files.push({ absolutePath, path: relativePath });
      }
    }
  }

  await walk(rootRealPath);
  files.sort((left, right) => compareText(left.path, right.path));

  return {
    root: rootRealPath,
    target,
    targetPath,
    files,
    findings,
    complete,
  };
}

async function findProjectRoot(start: string): Promise<string> {
  let current = start;
  while (true) {
    const gitPath = path.join(current, ".git");
    if (await pathExists(gitPath)) {
      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return start;
    }
    current = parent;
  }
}

async function pathExists(value: string): Promise<boolean> {
  return lstat(value)
    .then(() => true)
    .catch(() => false);
}

function isRecognized(relativePath: string): boolean {
  const parts = relativePath.split("/");
  const name = parts.at(-1) ?? "";

  if (name === "AGENTS.md" || name === "AGENTS.override.md") {
    return true;
  }
  if (name === "CLAUDE.md" || name === "CLAUDE.local.md") {
    return true;
  }
  if (relativePath === ".cursorrules" || relativePath === ".mcp.json") {
    return true;
  }

  for (let index = 0; index < parts.length - 1; index += 1) {
    if (
      parts[index] === ".codex" &&
      (parts[index + 1] === "config.toml" || parts[index + 1] === "hooks.json") &&
      index + 2 === parts.length
    ) {
      return true;
    }

    if (
      parts[index] === ".claude" &&
      parts[index + 1] === "rules" &&
      name.endsWith(".md")
    ) {
      return true;
    }

    if (
      parts[index] === ".cursor" &&
      parts[index + 1] === "rules" &&
      name.endsWith(".mdc")
    ) {
      return true;
    }
  }

  return (
    relativePath === ".claude/settings.json" ||
    relativePath === ".claude/settings.local.json" ||
    relativePath === ".cursor/cli.json" ||
    relativePath === ".cursor/hooks.json" ||
    relativePath === ".cursor/mcp.json" ||
    relativePath === ".cursor/permissions.json" ||
    relativePath === ".cursor/sandbox.json"
  );
}
