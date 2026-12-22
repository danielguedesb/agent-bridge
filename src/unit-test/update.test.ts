import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { latestRelease } from "../cli/update";
import { PROJECT, PROJECT_URL } from "../project";

const ROOT = join(import.meta.dir, "../..");
const endsAt = (url: string, ok = true) => (async () => ({ url, ok })) as unknown as typeof fetch;

describe("latestRelease", () => {
  test("reads the version from the page that GitHub forwards to", async () => {
    let asked = "";
    const fetchImpl = (async (url: string) => {
      asked = url;
      return { url: `${PROJECT_URL}/releases/tag/v1.2.3`, ok: true };
    }) as unknown as typeof fetch;
    expect(await latestRelease(fetchImpl)).toBe("1.2.3");
    expect(asked).toBe(`${PROJECT_URL}/releases/latest`);
  });

  test("follows a renamed repository", async () => {
    expect(await latestRelease(endsAt("https://github.com/new-owner/new-name/releases/tag/v1.2.3"))).toBe("1.2.3");
  });

  test("finds nothing without a release, for a prerelease or without a connection", async () => {
    expect(await latestRelease(endsAt(`${PROJECT_URL}/releases`))).toBeNull();
    expect(await latestRelease(endsAt(`${PROJECT_URL}/releases/tag/v1.2.3-beta.1`))).toBeNull();
    expect(await latestRelease(endsAt(`${PROJECT_URL}/releases/tag/v1.2.3`, false))).toBeNull();
    expect(await latestRelease((async () => { throw new Error("offline"); }) as unknown as typeof fetch)).toBeNull();
  });
});

describe("the fork stands on its own", () => {
  const read = (path: string) => readFileSync(join(ROOT, path), "utf-8");
  const manifest = JSON.parse(read("package.json"));

  test("install.sh and uninstall.sh name the same project and package as package.json", () => {
    const script = read("install.sh");
    expect(script).toContain(`:-${PROJECT_URL}/releases}`);
    expect(script).toContain(`package=${manifest.name}\n`);
    expect(script).toContain(`needs=${manifest.engines.bun.replace(">=", "")}\n`);
    expect(script).toContain(`https://raw.githubusercontent.com/${PROJECT}/master/install.sh`);
    const uninstall = `https://raw.githubusercontent.com/${PROJECT}/master/uninstall.sh`;
    expect(script).toContain(`uninstall=${uninstall}\n`);
    for (const file of ["uninstall.sh", "README.md"]) expect(read(file)).toContain(`curl -fsSL ${uninstall} | sh\n`);
    expect(read("uninstall.sh")).toContain(`for name in ${manifest.name} `);
  });

  test("nothing that installs, updates or ships leads to the original project", () => {
    expect(manifest.private).toBe(true); // Never on npm, not even by accident.
    const files = [
      "package.json", "install.sh", ".claude-plugin/marketplace.json", "plugins/agentbridge/.claude-plugin/plugin.json",
      "plugins/agentbridge/scripts/plugin-update-notice.mjs", "plugins/agentbridge/scripts/health-check.sh", "plugins/agentbridge/README.md",
      "src/cli.ts", "src/cli/init.ts", "src/cli/plugin-cache.ts", "src/cli/update.ts", "src/update-notifier.ts",
      "scripts/release.sh", "scripts/install-global.mjs",
    ];
    for (const file of files) expect({ file, original: read(file).match(/raysonmeng/g) }).toEqual({ file, original: null });
  });

  test("the documented install commands are the script's own", () => {
    const command = `curl -fsSL https://raw.githubusercontent.com/${PROJECT}/master/install.sh | sh`;
    for (const file of ["README.md", "docs/CLASSIC-PAIR.md", "docs/manual/manual-en.md", "docs/manual/manual.html", "site/index.html"]) {
      expect({ file, has: read(file).includes(command) }).toEqual({ file, has: true });
    }
    // One warning in the README and llms.txt names the original package. No guide installs it.
    for (const file of ["docs/CLASSIC-PAIR.md", "docs/manual/manual-en.md", "docs/manual/manual.html", "site/index.html", "site/assets/og.svg"]) {
      expect({ file, npm: /npm install -g @raysonmeng/.test(read(file)) }).toEqual({ file, npm: false });
    }
  });
});
