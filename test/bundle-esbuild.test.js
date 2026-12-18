import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  cleanEnv,
  cli,
  createProject,
  inject,
  NODE,
  readManifest,
  removeProject,
  ROOT,
  startDev,
} from "./support/helpers.js";

// The jeasx cli bundles with esbuild on Node, so these tests always run with Node
// (also with "bun test"). Bun uses its own bundler (see bundle-bun.test.js).
describe("bundling with esbuild", () => {
  test("bundles server routes and browser entries", async () => {
    const dir = createProject({
      "jeasx.config.js": `export default {
        ESBUILD_SERVER_OPTIONS: () => ({ define: { MARKER: '"server-marker"' }, loader: { ".png": "file" } }),
        ESBUILD_BROWSER_OPTIONS: async () => ({ define: { MARKER: '"browser-marker"' } }),
      };`,
      "src/[index].js": `import { x } from "./lib.js"; import f from "fastify"; export default () => MARKER + x + typeof f;`,
      "src/lib.js": `export const x = "-lib";`,
      "src/a/b/[...path].tsx": `export default () => <div />;`,
      "src/[page].css": `body { background: url(./img.png); }`,
      "src/img.png": "png",
      "src/index.ts": `const m: string = MARKER; console.log(m);`,
      "src/sub/index.css": `p { color: red }`,
      "src/helper.js": `not an entry point (`,
      "public/robots.txt": "robots",
      "public/index.js": "loses against dist",
      "public/.well-known/x.txt": "x",
    });
    try {
      const result = cli(dir, ["build"], { runtime: NODE });
      assert.equal(result.status, 0, result.stderr);
      const server = readFileSync(join(dir, "dist", "[index].js"), "utf8");
      assert.match(server, /server-marker/);
      assert.match(server, /-lib/);
      // Packages stay external for server routes.
      assert.match(server, /from"fastify"/);
      // Production builds are minified.
      assert.doesNotMatch(server, /\n.*\n.*\n/);
      assert.match(readFileSync(join(dir, "dist", "index.js"), "utf8"), /browser-marker/);
      assert.ok(existsSync(join(dir, "dist", "sub", "index.css")));
      assert.equal(existsSync(join(dir, "dist", "helper.js")), false);
      const manifest = await readManifest(dir);
      assert.deepEqual(manifest.routes, {
        "/[index]": "dist/[index].js",
        "/a/b/[...path]": "dist/a/b/[...path].js",
      });
      const files = Object.keys(manifest.files).sort();
      const asset = files.find((f) => /^\/img-[A-Z0-9]+\.png$/.test(f));
      assert.ok(asset, files.join());
      assert.deepEqual(
        files,
        ["/.well-known/x.txt", asset, "/index.js", "/robots.txt", "/sub/index.css"].sort(),
      );
      assert.equal(manifest.files["/index.js"], "dist/index.js");
      assert.equal(manifest.files["/robots.txt"], "public/robots.txt");
      // The asset is referenced with the public path.
      assert.match(
        readFileSync(join(dir, "dist", "[page].css"), "utf8"),
        new RegExp(`url\\("?${asset.replace(".", "\\.")}"?\\)`),
      );
    } finally {
      removeProject(dir);
    }
  });

  test("uses the common ancestor of the entry points as root", async () => {
    // Without "outbase", a single nested route ends up at the root of dist (like with Bun).
    const dir = createProject({ "src/pages/x/[index].js": `export default () => "x";` });
    try {
      assert.equal(cli(dir, ["build"], { runtime: NODE }).status, 0);
      assert.deepEqual((await readManifest(dir)).routes, { "/[index]": "dist/[index].js" });
    } finally {
      removeProject(dir);
    }
  });

  test("server routes in src/routes are served from the root, next to browser entries in src", async () => {
    // Server and browser builds compute their roots separately.
    const dir = createProject({
      "src/routes/[index].ts": `export default () => "home";`,
      "src/routes/api/[items].ts": `export default () => [];`,
      "src/index.ts": `console.log("browser");`,
      "src/css/index.css": `body { margin: 0 }`,
    });
    try {
      assert.equal(cli(dir, ["build"], { runtime: NODE }).status, 0);
      const manifest = await readManifest(dir);
      assert.deepEqual(manifest.routes, {
        "/[index]": "dist/[index].js",
        "/api/[items]": "dist/api/[items].js",
      });
      assert.deepEqual(Object.keys(manifest.files).sort(), ["/css/index.css", "/index.js"]);
    } finally {
      removeProject(dir);
    }
  });

  test("the build announces esbuild and writes no color codes", () => {
    const dir = createProject({ "src/[index].js": `export default () => "x";` });
    try {
      // Without NO_COLOR, so only the bundler decides about colors (output isn't a terminal).
      const result = cli(dir, ["build"], { runtime: NODE, env: { NO_COLOR: undefined } });
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /Bundling with esbuild v\d/);
      assert.doesNotMatch(result.stdout + result.stderr, /\x1b\[/);
    } finally {
      removeProject(dir);
    }
  });

  test("environment variables reach browser bundles only via define", () => {
    const dir = createProject({
      ".env": "SECRET=top-secret-value",
      "jeasx.config.js": `export default {
        ESBUILD_BROWSER_OPTIONS: () => ({ define: { "process.env.PUBLIC_API": '"public-value"' } }),
        BUN_BROWSER_OPTIONS: () => ({ define: { "process.env.PUBLIC_API": '"public-value"' } }),
      };`,
      "src/[index].js": `export default () => process.env.SECRET;`,
      "src/index.js": `console.log(process.env.SECRET, process.env.PUBLIC_API);`,
    });
    try {
      assert.equal(cli(dir, ["build"], { runtime: NODE }).status, 0);
      const browser = readFileSync(join(dir, "dist", "index.js"), "utf8");
      assert.doesNotMatch(browser, /top-secret-value/);
      assert.match(browser, /public-value/);
      // Server routes read environment variables at runtime, they aren't baked into dist.
      assert.doesNotMatch(
        readFileSync(join(dir, "dist", "[index].js"), "utf8"),
        /top-secret-value/,
      );
      assert.equal(inject(dir, [{ url: "/" }])[0].body, "top-secret-value");
    } finally {
      removeProject(dir);
    }
  });

  test("browser entries in a dedicated folder are served from the root", async () => {
    const dir = createProject({
      "src/[index].js": `export default () => "home";`,
      "src/browser/index.tsx": `const n: number = 1; console.log(n);`,
      "src/browser/admin/index.css": `body { margin: 0 }`,
      "src/browser/utils/date.js": `export const today = () => new Date();`,
    });
    try {
      assert.equal(cli(dir, ["build"], { runtime: NODE }).status, 0);
      const manifest = await readManifest(dir);
      assert.deepEqual(Object.keys(manifest.files).sort(), ["/admin/index.css", "/index.js"]);
    } finally {
      removeProject(dir);
    }
  });

  test("tsconfig.json may extend the config shipped with jeasx", () => {
    // As in an installed project: node_modules/jeasx is this package.
    const dir = createProject({
      "tsconfig.json": JSON.stringify({ extends: "./node_modules/jeasx/tsconfig.json" }),
      "src/[index].jsx": `export default () => <p>extended</p>;`,
    });
    try {
      mkdirSync(join(dir, "node_modules"));
      symlinkSync(ROOT, join(dir, "node_modules", "jeasx"), "dir");
      assert.equal(cli(dir, ["build"], { runtime: NODE }).status, 0);
      assert.match(readFileSync(join(dir, "dist", "[index].js"), "utf8"), /jsx-async-runtime/);
      assert.equal(inject(dir, [{ url: "/" }])[0].body, "<p>extended</p>");
    } finally {
      removeProject(dir);
    }
  });

  test("development builds aren't minified", async () => {
    const dir = createProject({
      "src/[index].js": `export default function route() {\n  return "dev";\n}`,
    });
    // "jeasx dev" keeps watching, so wait for the first build and stop it.
    const child = spawn(NODE, [join(ROOT, "cli.js"), "dev"], {
      cwd: dir,
      env: cleanEnv({ PORT: "0", HOST: "127.0.0.1" }),
      stdio: "ignore",
    });
    try {
      const file = join(dir, "dist", "[index].js");
      for (let i = 0; i < 100 && !existsSync(file); i++) await sleep(50);
      const output = readFileSync(file, "utf8");
      assert.match(output, /function route\(\) \{\n\s+return "dev";\n\}/);
    } finally {
      child.kill("SIGTERM");
      if (child.exitCode === null) await once(child, "exit");
      removeProject(dir);
    }
  });

  test("dev runs the first build only once", async () => {
    const dir = createProject({
      "jeasx.config.js": `export default {
        ESBUILD_SERVER_OPTIONS: () => ({
          plugins: [{ name: "log", setup: (build) => build.onStart(() => console.log("build started")) }],
        }),
      };`,
      "src/[index].js": `export default () => "x";`,
    });
    let dev;
    try {
      dev = await startDev(dir, NODE);
      await dev.settle();
      assert.equal(dev.count(/build started/g), 1, dev.output());
    } finally {
      await dev?.stop();
      removeProject(dir);
    }
  });
});
