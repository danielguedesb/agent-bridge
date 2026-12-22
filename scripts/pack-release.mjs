#!/usr/bin/env bun
/**
 * Pack the built CLI and plugin into the file that a GitHub release offers:
 *
 *   bun scripts/pack-release.mjs [agentbridge.tgz]
 *
 * It holds everything that install.sh needs and nothing to run on install. The
 * scripts in package.json are for a checkout, and Bun would warn about them.
 * Run `bun run build:cli` and `bun run build:plugin` first.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = resolve(process.argv[2] ?? "agentbridge.tgz");
const { scripts, devDependencies, ...manifest } = JSON.parse(readFileSync(join(root, "package.json"), "utf-8"));
manifest.files = manifest.files.filter((path) => !path.startsWith("scripts/"));

const stage = mkdtempSync(join(tmpdir(), "agentbridge-pack-"));
try {
  for (const path of manifest.files) cpSync(join(root, path), join(stage, path), { recursive: true });
  // Bun writes the path of each source file into a bundle. Outside this project, it names someone's folders.
  for (const path of new Bun.Glob("**/*.js").scanSync(stage)) {
    const outside = readFileSync(join(stage, path), "utf-8").match(/^\/\/ (\.\.\/|\/).*/m);
    if (outside) throw new Error(`${path} names a folder outside this project: ${outside[0]}\nRun bun install here and build again.`);
  }
  writeFileSync(join(stage, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  execFileSync(process.execPath, ["pm", "pack", "--quiet", "--filename", target], { cwd: stage, stdio: ["ignore", "ignore", "inherit"] });
} finally {
  rmSync(stage, { recursive: true, force: true });
}
console.log(`${target}: ${manifest.name} ${manifest.version}`);
