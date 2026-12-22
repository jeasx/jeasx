import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  BUN,
  cli,
  createProject,
  HAS_BUN,
  NODE,
  readManifest,
  removeProject,
  startDev,
  writeFiles,
} from "./support/helpers.js";

describe("cli", () => {
  test("prints usage and fails without a valid command", () => {
    const dir = createProject({});
    try {
      for (const args of [[], ["unknown"]]) {
        const result = cli(dir, args);
        assert.equal(result.status, 1);
        assert.match(result.stdout, /Usage: jeasx \[dev\|build\|start\|clean\]/);
      }
    } finally {
      removeProject(dir);
    }
  });

  test("clean removes dist", () => {
    const dir = createProject({ "dist/old.txt": "old" });
    try {
      assert.equal(cli(dir, ["clean"]).status, 0);
      assert.equal(existsSync(join(dir, "dist")), false);
      // Cleaning without dist works, too.
      assert.equal(cli(dir, ["clean"]).status, 0);
    } finally {
      removeProject(dir);
    }
  });

  test("build creates src and dist, removes stale outputs and writes the manifest", async () => {
    const dir = createProject({ "dist/stale.txt": "stale" });
    try {
      const result = cli(dir, ["build"]);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(existsSync(join(dir, "src")));
      assert.equal(existsSync(join(dir, "dist", "stale.txt")), false);
      assert.deepEqual(await readManifest(dir), { routes: {}, files: {} });
    } finally {
      removeProject(dir);
    }
  });

  test("build requires a jeasx.config.js", () => {
    const dir = createProject({ "src/[index].js": `export default () => "x";` });
    try {
      rmSync(join(dir, "jeasx.config.js"));
      const result = cli(dir, ["build"]);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /jeasx\.config\.js/);
    } finally {
      removeProject(dir);
    }
  });

  test("building twice gives the same output", async () => {
    const dir = createProject({
      "src/[index].js": `export default () => "x";`,
      "src/index.js": `console.log("browser");`,
      "public/robots.txt": "robots",
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const first = [
        await readManifest(dir),
        readFileSync(join(dir, "dist", "[index].js"), "utf8"),
      ];
      assert.equal(cli(dir, ["build"]).status, 0);
      const second = [
        await readManifest(dir),
        readFileSync(join(dir, "dist", "[index].js"), "utf8"),
      ];
      assert.deepEqual(second, first);
    } finally {
      removeProject(dir);
    }
  });

  test("build ignores NODE_ENV=development from a .env file", async () => {
    for (const bundler of ["esbuild", ...(HAS_BUN ? ["bun"] : [])]) {
      const dir = createProject({
        "src/[index].js": `export default () => "x";`,
        ".env": "NODE_ENV=development",
      });
      try {
        // In development mode, the bundler would watch for changes and never exit.
        const result = cli(dir, ["build"], { env: { JEASX_BUNDLER: bundler }, timeout: 30_000 });
        assert.deepEqual([result.status, result.signal], [0, null], `${bundler}\n${result.stderr}`);
        assert.deepEqual((await readManifest(dir)).routes, { "/[index]": "dist/[index].js" });
      } finally {
        removeProject(dir);
      }
    }
  });

  test("build fails on bundling errors", () => {
    const dir = createProject({ "src/[index].js": `export default (` });
    try {
      assert.notEqual(cli(dir, ["build"]).status, 0);
    } finally {
      removeProject(dir);
    }
  });

  test("build with JEASX_BUNDLER=bun reports a missing Bun installation", () => {
    const dir = createProject({});
    try {
      // Force the Node runtime: with Bun, the CLI bundles in-process and doesn't need
      // to find a Bun binary. The path must be absolute, as PATH is emptied for the
      // child below.
      const runtime = process.versions.bun
        ? spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim()
        : process.execPath;
      // An empty PATH directory hides the "bun" binary. There is no "bun" package in
      // node_modules, so the CLI can't resolve a bundled binary either.
      const path = join(dir, "path");
      mkdirSync(path);
      const result = cli(dir, ["build"], { runtime, env: { JEASX_BUNDLER: "bun", PATH: path } });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Bun not found\. Install it with: npm install bun/);
    } finally {
      removeProject(dir);
    }
  });

  test("manifest skips route outputs and itself", async () => {
    const dir = createProject({});
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      mkdirSync(join(dir, "dist", "x"));
      writeFileSync(join(dir, "dist", "x", "[a].js"), "export default 1;");
      writeFileSync(join(dir, "dist", "x", "[a].js.map"), "{}");
      writeFileSync(join(dir, "dist", "[b].css"), "");
      writeFileSync(join(dir, "dist", "plain.js"), "");
      const { spawnSync } = await import("node:child_process");
      const { ROOT } = await import("./support/helpers.js");
      assert.equal(
        spawnSync(process.execPath, [join(ROOT, "build-manifest.js")], { cwd: dir }).status,
        0,
      );
      assert.deepEqual(await readManifest(dir), {
        routes: { "/x/[a]": "dist/x/[a].js" },
        files: { "/plain.js": "dist/plain.js" },
      });
    } finally {
      removeProject(dir);
    }
  });
});

describe("choosing the bundler", { skip: !HAS_BUN && "bun is not installed" }, () => {
  // JEASX_BUNDLER=bun with Node is covered by the tests of the Bun bundler.
  for (const [name, runtime, bundler, expected] of [
    ["Node uses esbuild by default", NODE, undefined, "esbuild"],
    ["Bun uses its own bundler by default", BUN, undefined, "Bun"],
    ["Bun uses esbuild if JEASX_BUNDLER=esbuild", BUN, "esbuild", "esbuild"],
    ["Bun uses its own bundler if JEASX_BUNDLER=bun", BUN, "bun", "Bun"],
  ]) {
    test(name, async () => {
      const dir = createProject({ "src/[index].js": `export default () => "x";` });
      try {
        const result = cli(dir, ["build"], { runtime, env: { JEASX_BUNDLER: bundler } });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stdout, new RegExp(`Bundling with ${expected} v`));
        assert.deepEqual((await readManifest(dir)).routes, { "/[index]": "dist/[index].js" });
      } finally {
        removeProject(dir);
      }
    });
  }

  test("dev with Bun rebuilds with esbuild if JEASX_BUNDLER=esbuild", async () => {
    const dir = createProject({ "src/[index].js": `export default () => "first";` });
    const output = () => readFileSync(join(dir, "dist", "[index].js"), "utf8");
    let dev;
    try {
      dev = await startDev(dir, BUN, { JEASX_BUNDLER: "esbuild" });
      assert.match(dev.output(), /Bundling with esbuild v/);
      assert.match(output(), /first/);
      writeFiles(dir, { "src/[index].js": `export default () => "second";` });
      await dev.waitFor(() => output().includes("second"));
    } finally {
      await dev?.stop();
      removeProject(dir);
    }
  });
});

describe("package", () => {
  test("entry points of the exports map", () => {
    // Projects in test/.tmp have no package.json, so "jeasx" resolves to this package.
    const dir = createProject({
      "check.js": `import { createRequire } from "node:module";
        import server from "jeasx";
        import serverless from "jeasx/serverless";
        import serverlessJs from "jeasx/serverless.js";
        import env from "jeasx/env.js";
        const tsconfig = createRequire(import.meta.url)("jeasx/tsconfig.json");
        console.log(JSON.stringify({
          same: server === serverless && server === serverlessJs,
          fastify: typeof server.inject,
          listening: server.server.listening,
          env: typeof env,
          jsx: tsconfig.compilerOptions.jsxImportSource,
        }));
        await server.close();`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const result = spawnSync(process.execPath, ["check.js"], { cwd: dir, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        same: true,
        fastify: "function",
        // Importing the package never starts the server.
        listening: false,
        env: "function",
        jsx: "jsx-async-runtime",
      });
    } finally {
      removeProject(dir);
    }
  });
});
