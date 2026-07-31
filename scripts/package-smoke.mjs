import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const repositoryRoot = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(
  await readFile(path.join(repositoryRoot, "package.json"), "utf8"),
);
const temporaryRoot = await mkdtemp(path.join(tmpdir(), "ruletrace-package-"));

try {
  runNpm(["pack", "--pack-destination", temporaryRoot], repositoryRoot);

  const archiveName = `${manifest.name.replace(/^@/u, "").replace("/", "-")}-${manifest.version}.tgz`;
  const archivePath = path.join(temporaryRoot, archiveName);
  const consumerPath = path.join(temporaryRoot, "consumer");
  await mkdir(consumerPath);
  await writeFile(
    path.join(consumerPath, "package.json"),
    '{"name":"ruletrace-package-smoke","private":true,"type":"module"}\n',
    "utf8",
  );

  runNpm(
    [
      "install",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      archivePath,
    ],
    consumerPath,
  );

  const installedRoot = path.join(
    consumerPath,
    "node_modules",
    manifest.name,
  );
  const binName = process.platform === "win32" ? "ruletrace.cmd" : "ruletrace";
  await access(path.join(consumerPath, "node_modules", ".bin", binName));

  const version = run(
    process.execPath,
    [path.join(installedRoot, "dist", "cli.js"), "--version"],
    consumerPath,
  ).trim();
  assert.equal(version, manifest.version);

  run(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      "import('ruletrace').then((value) => { if (typeof value.auditProject !== 'function') process.exit(1); })",
    ],
    consumerPath,
  );

  process.stdout.write(`Package smoke test passed for ruletrace ${manifest.version}.\n`);
} finally {
  await rm(temporaryRoot, { recursive: true, force: true });
}

function runNpm(arguments_, cwd) {
  const npmCli = process.env.npm_execpath;
  return npmCli === undefined
    ? run("npm", arguments_, cwd)
    : run(process.execPath, [npmCli, ...arguments_], cwd);
}

function run(command, arguments_, cwd) {
  const result = spawnSync(command, arguments_, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(`${command} exited ${result.status}${detail === "" ? "" : `: ${detail}`}`);
  }
  return result.stdout;
}
