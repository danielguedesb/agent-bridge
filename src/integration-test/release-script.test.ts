import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

setDefaultTimeout(30_000);

const ROOT = process.cwd();

// Real Git and Bun, but no network or access to the user's install. Use tiny
// fixture builds so running the release gate doesn't recurse into bun run check.
const fixtures: string[] = [];
afterAll(() => {
  for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

function releaseFixture() {
  const dir = mkdtempSync(join(tmpdir(), "release test-"));
  fixtures.push(dir);
  const cwd = join(dir, "checkout");
  const remote = join(dir, "origin.git");
  const env = {
    PATH: [dir, process.env.PATH].join(":"),
    HOME: dir, TMPDIR: dir, FIXTURE: dir,
    GIT_ALLOW_PROTOCOL: "file", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  };
  function git(...args: string[]) {
    return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  }
  symlinkSync(process.execPath, join(dir, "bun"));
  mkdirSync(cwd);
  git("init", "--bare", "--initial-branch=master", remote);
  git("clone", "--quiet", remote, ".");
  git("config", "user.name", "Release test");
  git("config", "user.email", "test@example.invalid");
  function file(name: string, text: string) {
    const path = join(cwd, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  for (const script of ["release.sh", "bump-version.mjs", "bundle-commit.cjs", "pack-release.mjs"]) {
    file("scripts/" + script, readFileSync(join(ROOT, "scripts", script), "utf8"));
  }

  const plugin = { name: "test-plugin", version: "1.2.3" };
  file("package.json", JSON.stringify({
    ...plugin, packageManager: "bun@" + Bun.version, repository: { url: "https://github.com/example/shop.git" },
    files: ["dist/", "install.sh"], scripts: {
      "build:plugin": "sh build.sh plugin", "build:cli": "sh build.sh cli",
      check: "sh build.sh check", "smoke:built": "sh build.sh smoke",
    },
  }));
  file(".claude-plugin/marketplace.json", JSON.stringify({ plugins: [plugin] }));
  file("plugins/agentbridge/.claude-plugin/plugin.json", JSON.stringify(plugin));
  for (const bundle of ["bridge-server", "daemon"]) {
    file("plugins/agentbridge/server/" + bundle + ".js", 'commit: defineString("abc1234", "source")\n');
  }
  file(".gitignore", "dist/\nnode_modules/\n");
  file("dist/cli.js", "existing build");
  file("build.sh", `set -eu
echo "$1" >> "$FIXTURE/steps"
case "$1" in
  plugin)
    test "$AGENTBRIDGE_BUILD_COMMIT_OVERRIDE" = abc1234
    for f in plugins/agentbridge/server/*.js; do bun -p 'require("./package.json").version' >> "$f"; done ;;
  cli)
    mkdir dist
    echo '#!/bin/sh' > dist/cli.js
    echo "echo agentbridge v$(bun -p 'require("./package.json").version')" >> dist/cli.js
    if [ "$FAIL" = paths ]; then echo "// ../../home/me/node_modules/a.js" >> dist/cli.js; fi
    chmod +x dist/cli.js ;;
  check) test "$FAIL" != check ;;
  smoke) test -x dist/cli.js ;;
esac
`);
  file("scripts/smoke-release.mjs", `import { appendFileSync, statSync } from "node:fs";
if (!statSync(process.argv[2]).size || process.env.FAIL === "pack") process.exit(1);
appendFileSync(process.env.FIXTURE + "/steps", "pack\\n");
`);
  // A published fixture is available only through the fake gh's copy.
  file("install.sh", `set -eu
test -z "$(ls -A "$HOME")"
test -z "\${BUN_INSTALL:-}"
mkdir -p "$HOME/.bun/bin"
tar -xzOf "$HOME/../published.tgz" package/dist/cli.js > "$HOME/.bun/bin/abg"
if [ -f "$HOME/../stale" ]; then echo "echo agentbridge v1.2.3" >> "$HOME/.bun/bin/abg"; fi
chmod +x "$HOME/.bun/bin/abg"
`);
  writeFileSync(join(dir, "gh"), `#!/bin/sh
set -eu
echo "$*" >> "$FIXTURE/gh.log"
if [ "$1" = auth ]; then test "$FAIL" != auth; exit; fi
test "$1 $2" = "release create"
test "$FAIL" != github
out=$(dirname "$4")
cp "$4" "$out/published.tgz"
while [ "$1" != --notes-file ]; do shift; done
cp "$2" "$FIXTURE/published.md"
if [ "$FAIL" = install ]; then touch "$out/stale"; fi
`, { mode: 0o755 });
  git("add", ".");
  git("commit", "-m", "feat: old feature");
  git("tag", "v1.2.3");
  for (const title of ["feat: ship", "fix(cli): tidy", "docs: guide"]) git("commit", "--allow-empty", "-m", title);
  git("push", "--quiet", "--tags", "origin", "master");
  const base = git("rev-parse", "HEAD");
  async function release(args: string[], fail = "", answer = "") {
    const child = Bun.spawn(["bash", "scripts/release.sh", ...args], {
      cwd, env: { ...env, FAIL: fail, BUN_INSTALL: join(dir, "unused") }, stdin: Buffer.from(answer), stdout: "pipe", stderr: "pipe",
    });
    const [out, err, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { exit, output: out + err };
  }
  const read = (path: string) => readFileSync(join(dir, path), "utf8");
  const published = () => git("--git-dir=" + remote, "rev-parse", "master");
  return { dir, git, file, read, base, remote, published, release };
}

// Mostly waits for other processes, so all of them run at once.
describe.concurrent("scripts/release.sh", () => {
  test("dry run verifies the tarball without authentication or checkout changes", async () => {
    const f = releaseFixture();
    const result = await f.release(["minor", "--dry-run"], "auth");
    expect(result.output).toContain("Tested example/shop v1.3.0");
    expect(result.exit).toBe(0);
    const asset = result.output.match(/Package: (.+agentbridge\.tgz)/)![1];
    expect(existsSync(asset)).toBe(true);
    expect(existsSync(join(f.dir, "gh.log"))).toBe(false);
    expect(f.read("steps")).toBe("plugin\ncli\ncheck\nsmoke\npack\n");
    expect(f.read("checkout/dist/cli.js")).toBe("existing build");
    expect(f.git("status", "--porcelain")).toBe("");
    expect(f.git("rev-parse", "HEAD")).toBe(f.base);
    expect(f.git("tag")).toBe("v1.2.3");
    expect(f.published()).toBe(f.base);
  });

  test("commits both bundles and three manifests, pushes both refs and verifies the published version", async () => {
    const f = releaseFixture();
    // For someone who signs every commit and tag.
    const key = join(f.dir, "key");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    f.git("config", "gpg.format", "ssh");
    f.git("config", "user.signingKey", key);
    f.git("config", "commit.gpgSign", "true");
    f.git("config", "tag.gpgSign", "true");
    const result = await f.release(["patch"], "", "y\n");
    expect(result.output).toContain("Verified agentbridge v1.2.4");
    expect(result.exit).toBe(0);
    expect(f.git("log", "-1", "--format=%s")).toBe("chore(release): v1.2.4");
    expect(f.git("diff", "--name-only", f.base, "HEAD").split("\n")).toEqual([
      ".claude-plugin/marketplace.json", "package.json", "plugins/agentbridge/.claude-plugin/plugin.json",
      "plugins/agentbridge/server/bridge-server.js", "plugins/agentbridge/server/daemon.js",
    ]);
    expect(f.git("status", "--porcelain")).toBe("");
    expect(f.published()).toBe(f.git("rev-parse", "HEAD"));
    expect(f.git("--git-dir=" + f.remote, "rev-parse", "v1.2.4^{commit}")).toBe(f.published());
    for (const object of [["commit", "HEAD"], ["tag", "v1.2.4"]]) expect(f.git("cat-file", ...object)).toContain("BEGIN SSH SIGNATURE");
    expect(f.read("gh.log")).toMatch(/release create v1\.2\.4 .*agentbridge\.tgz --repo example\/shop --verify-tag/);
    const notes = f.read("published.md");
    expect(notes).toContain("feat: ship");
    expect(notes).toContain("fix(cli): tidy");
    expect(notes).not.toContain("old feature");
    expect(notes).not.toContain("docs: guide");
    expect(notes).toContain("https://raw.githubusercontent.com/example/shop/master/install.sh | sh");
    expect(notes.trim().endsWith("abg update")).toBe(true);
  });

  test("a failed check, failed package smoke or declined release leaves master intact", async () => {
    const f = releaseFixture();
    for (const step of ["check", "pack", "paths"]) {
      const result = await f.release(["patch", "--yes"], step);
      expect(result.exit).not.toBe(0);
      expect(result.output).toContain("No release commit");
      expect(result.output.includes("names a folder outside this project: // ../../home/me/")).toBe(step === "paths");
    }
    expect((await f.release(["patch"], "", "\n")).output).toContain("Cancelled");
    expect(f.git("status", "--porcelain")).toBe("");
    expect(f.git("rev-parse", "HEAD")).toBe(f.base);
    expect(f.git("tag")).toBe("v1.2.3");
    expect(f.published()).toBe(f.base);
    expect(f.read("gh.log")).not.toContain("release create");
  });

  test("rejects missing auth, dirty or wrong branch, and unpublished changes before building", async () => {
    const f = releaseFixture();
    expect((await f.release(["patch", "--yes"], "auth")).output).toContain("gh auth login");
    f.git("checkout", "-b", "feature");
    expect((await f.release(["patch", "--dry-run"])).output).toContain("Run on master");
    f.git("checkout", "master");
    f.file("mine", "leave me alone");
    expect((await f.release(["patch", "--dry-run"])).output).toContain("clean checkout");
    f.git("add", "mine");
    f.git("commit", "-m", "another change");
    expect((await f.release(["patch", "--dry-run"])).output).toContain("origin/master");
    expect(f.read("checkout/mine")).toBe("leave me alone");
    expect(existsSync(join(f.dir, "steps"))).toBe(false);
  });

  test("rejects an existing release tag or mismatched Bun before building", async () => {
    const f = releaseFixture();
    f.git("tag", "v1.2.4");
    expect((await f.release(["patch", "--dry-run"])).output).toContain("v1.2.4 already exists");
    const pkg = JSON.parse(f.read("checkout/package.json"));
    f.file("package.json", JSON.stringify({ ...pkg, packageManager: "bun@0.0.1" }));
    f.git("commit", "-am", "change the build tool");
    f.git("push", "origin", "master");
    expect((await f.release(["minor", "--yes"])).output).toContain("Use bun@0.0.1");
    expect(existsSync(join(f.dir, "steps"))).toBe(false);
  });

  test("a rejected tag leaves remote master intact and gives an atomic retry command", async () => {
    const f = releaseFixture();
    writeFileSync(join(f.remote, "hooks/update"), '#!/bin/sh\ntest "$1" != refs/tags/v1.2.4\n', { mode: 0o755 });
    const result = await f.release(["patch", "--yes"]);
    expect(result.exit).not.toBe(0);
    expect(result.output).toContain("git push --atomic origin master v1.2.4");
    expect(f.published()).toBe(f.base);
    expect(f.git("rev-parse", "v1.2.4^{commit}")).toBe(f.git("rev-parse", "HEAD"));
    expect(f.read("gh.log")).not.toContain("release create");
  });

  test("after a push, a failed upload reports how to publish the tested tarball", async () => {
    const f = releaseFixture();
    const result = await f.release(["patch", "--yes"], "github");
    expect(result.exit).not.toBe(0);
    expect(result.output).toContain("gh release create v1.2.4");
    expect(result.output).toContain("--verify-tag");
    expect(f.published()).toBe(f.git("rev-parse", "v1.2.4^{commit}"));
    expect(existsSync(result.output.match(/Package: (.+agentbridge\.tgz)/)![1])).toBe(true);
  });

  test("custom notes replace the log and a failed final proof reports the live release", async () => {
    const f = releaseFixture();
    writeFileSync(join(f.dir, "notes file"), "Custom notes");
    const result = await f.release(["major", "--yes", "--notes", "../notes file"], "install");
    expect(result.exit).not.toBe(0);
    expect(result.output).toContain("v2.0.0 is live");
    expect(result.output).toContain("Fresh install reported");
    expect(f.read("published.md")).toStartWith("Custom notes");
    expect(f.read("published.md")).toContain("abg update");
    expect(f.read("published.md")).not.toContain("feat: ship");
  });
});
