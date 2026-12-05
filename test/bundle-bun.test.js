import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { BUN, cleanEnv, cli, createProject, HAS_BUN, inject, NODE, readManifest, removeProject, ROOT } from "./support/helpers.js";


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

  test("dev rebuilds once for a burst of changes and picks up new folders", async () => {
    const dir = createProject({ "src/[index].js": /* js */ `export default () => "v0";` });
    const child = spawn(BUN, [join(ROOT, "cli.js"), "dev"], {
      cwd: dir,
      env: cleanEnv({ PORT: "0", HOST: "127.0.0.1" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const builds = () => output.match(/Done in/g)?.length ?? 0;
    const waitFor = async (condition) => {
      for (let i = 0; i < 100 && !condition(); i++) await sleep(50);
      assert.ok(condition(), output);
    };
    try {
      await waitFor(() => builds() === 1);
      // Several saves in a row are debounced into one build.
      for (let i = 1; i <= 5; i++) {
        writeFileSync(join(dir, "src", "[index].js"), `export default () => "v${i}";`);
      }
      await waitFor(() => builds() === 2);
      await sleep(300);
      assert.equal(builds(), 2, output);
      assert.match(readFileSync(join(dir, "dist", "[index].js"), "utf8"), /v5/);
      // Folders created while watching are watched, too.
      mkdirSync(join(dir, "src", "added"));
      writeFileSync(join(dir, "src", "added", "[index].js"), /* js */ `export default () => "added";`);
      await waitFor(() => existsSync(join(dir, "dist", "added", "[index].js")));
    } finally {
      child.kill("SIGTERM");
      if (child.exitCode === null) await once(child, "exit");
      removeProject(dir);
    }
  });

  test("builds of Bun and esbuild run on both Node and Bun", () => {
    const files = {
      "src/[index].jsx": /* jsx */ `export default ({ request }) => <p>{process.versions.bun ? "bun" : "node"} {request.path}</p>;`,
      "src/index.js": /* js */ `console.log("browser");`,
      "public/robots.txt": "robots",
    };
    for (const [bundler, server] of [[BUN, NODE], [NODE, BUN]]) {
      const dir = createProject(files);
      try {
        const result = cli(dir, ["build"], { runtime: bundler });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        const [page, browser, robots] = inject(dir, [{ url: "/" }, { url: "/index.js" }, { url: "/robots.txt" }], {}, server);
        const runtime = server === BUN ? "bun" : "node";
        assert.equal(page.body, `<p>${runtime} /</p>`, `built with ${bundler}`);
        assert.match(browser.body, /browser/);
        assert.equal(robots.body, "robots");
      } finally {
        removeProject(dir);
      }
    }
  });

  test("environment variables reach browser bundles only via define", () => {
    const dir = createProject({
      ".env": "SECRET=top-secret-value",
      "jeasx.config.js": /* js */ `export default {
        ESBUILD_BROWSER_OPTIONS: () => ({ define: { "process.env.PUBLIC_API": '"public-value"' } }),
        BUN_BROWSER_OPTIONS: () => ({ define: { "process.env.PUBLIC_API": '"public-value"' } }),
      };`,
      "src/[index].js": /* js */ `export default () => process.env.SECRET;`,
      "src/index.js": /* js */ `console.log(process.env.SECRET, process.env.PUBLIC_API);`,
    });
    try {
      assert.equal(build(dir).status, 0);
      const browser = readFileSync(join(dir, "dist", "index.js"), "utf8");
      assert.doesNotMatch(browser, /top-secret-value/);
      assert.match(browser, /public-value/);
      // Server routes read environment variables at runtime, they aren't baked into dist.
      assert.doesNotMatch(readFileSync(join(dir, "dist", "[index].js"), "utf8"), /top-secret-value/);
      assert.equal(inject(dir, [{ url: "/" }])[0].body, "top-secret-value");
    } finally {
      removeProject(dir);
    }
  });

  test("browser entries in a dedicated folder are served from the root", async () => {
    const dir = createProject({
      "src/[index].js": /* js */ `export default () => "home";`,
      "src/browser/index.tsx": /* tsx */ `const n: number = 1; console.log(n);`,
      "src/browser/admin/index.css": /* css */ `body { margin: 0 }`,
      "src/browser/utils/date.js": /* js */ `export const today = () => new Date();`,
    });
    try {
      assert.equal(build(dir).status, 0);
      const manifest = await readManifest(dir);
      assert.deepEqual(Object.keys(manifest.files).sort(), ["/admin/index.css", "/index.js"]);
    } finally {
      removeProject(dir);
    }
  });

  test("tsconfig.json may extend the config shipped with jeasx", () => {
    // As in an installed project: node_modules/jeasx is this package.
    // A package name ("jeasx/tsconfig.json") isn't resolved by Bun, so the path is relative.
    const dir = createProject({
      "tsconfig.json": JSON.stringify({ extends: "./node_modules/jeasx/tsconfig.json" }),
      "src/[index].jsx": /* jsx */ `export default () => <p>extended</p>;`,
    });
    try {
      mkdirSync(join(dir, "node_modules"));
      symlinkSync(ROOT, join(dir, "node_modules", "jeasx"), "dir");
      assert.equal(build(dir).status, 0);
      assert.match(readFileSync(join(dir, "dist", "[index].js"), "utf8"), /jsx-async-runtime/);
      assert.equal(inject(dir, [{ url: "/" }])[0].body, "<p>extended</p>");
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
