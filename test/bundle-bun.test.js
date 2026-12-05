import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { cli, createProject, readManifest, removeProject } from "./support/helpers.js";

const BUN = process.env.BUN || "bun";
const HAS_BUN = spawnSync(BUN, ["--version"]).status === 0;

describe("bundling with Bun", { skip: !HAS_BUN && "bun is not installed" }, () => {
  const build = (dir) => cli(dir, ["build"], { runtime: BUN });

  test("bundles server routes and browser entries into the same paths as esbuild", () => {
    const dir = createProject({
      "jeasx.config.js": /* js */ `export default {
        BUN_SERVER_OPTIONS: () => ({ define: { MARKER: '"server-marker"' } }),
        BUN_BROWSER_OPTIONS: async () => ({ define: { MARKER: '"browser-marker"' } }),
      };`,
      "src/[index].js": /* js */ `import f from "fastify"; export default () => MARKER + typeof f;`,
      "src/a/b/[...path].jsx": /* jsx */ `export default () => <div />;`,
      "src/index.js": /* js */ `console.log(MARKER);`,
      "src/helper.js": /* js */ `not an entry point (`,
    });
    try {
      const result = build(dir);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Bundling with Bun v/);
      const server = readFileSync(join(dir, "dist", "[index].js"), "utf8");
      assert.match(server, /server-marker/);
      assert.match(server, /from\s*"fastify"/);
      assert.ok(existsSync(join(dir, "dist", "a", "b", "[...path].js")));
      assert.match(readFileSync(join(dir, "dist", "index.js"), "utf8"), /browser-marker/);
      assert.match(readFileSync(join(dir, "dist", ".jeasx.manifest.js"), "utf8"), /"\/a\/b\/\[\.\.\.path\]":"dist\/a\/b\/\[\.\.\.path\]\.js"/);
    } finally {
      removeProject(dir);
    }
  });

  test("uses the common ancestor of entry points as root and skips empty entry points", () => {
    const dir = createProject({ "src/pages/x/[index].js": /* js */ `export default () => "x";` });
    try {
      assert.equal(build(dir).status, 0);
      assert.ok(existsSync(join(dir, "dist", "[index].js")));
      assert.equal(existsSync(join(dir, "dist", "index.js")), false);
    } finally {
      removeProject(dir);
    }
  });

  test("server routes in src/routes are served from the root, next to browser entries in src", async () => {
    // Server and browser builds compute their roots separately.
    const dir = createProject({
      "src/routes/[index].ts": /* ts */ `export default () => "home";`,
      "src/routes/api/[items].ts": /* ts */ `export default () => [];`,
      "src/index.ts": /* ts */ `console.log("browser");`,
      "src/css/index.css": /* css */ `body { margin: 0 }`,
    });
    try {
      assert.equal(build(dir).status, 0);
      const manifest = await readManifest(dir);
      assert.deepEqual(manifest.routes, { "/[index]": "dist/[index].js", "/api/[items]": "dist/api/[items].js" });
      assert.deepEqual(Object.keys(manifest.files).sort(), ["/css/index.css", "/index.js"]);
    } finally {
      removeProject(dir);
    }
  });

  test("fails on build errors", () => {
    const dir = createProject({ "src/[index].js": /* js */ `export default (` });
    try {
      const result = build(dir);
      assert.equal(result.status, 1);
      assert.match(result.stdout, /Failed in/);
    } finally {
      removeProject(dir);
    }
  });
});
