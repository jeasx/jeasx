import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  BUN,
  cleanEnv,
  cli,
  createProject,
  HAS_BUN,
  inject,
  NODE,
  readManifest,
  removeProject,
  ROOT,
  startDev,
} from "./support/helpers.js";

describe("bundling with Bun", { skip: !HAS_BUN && "bun is not installed" }, () => {
  const build = (dir) => cli(dir, ["build"], { runtime: BUN });

  test("bundles server routes and browser entries into the same paths as esbuild", () => {
    const dir = createProject({
      "jeasx.config.js": `export default {
        BUN_SERVER_OPTIONS: () => ({ define: { MARKER: '"server-marker"' } }),
        BUN_BROWSER_OPTIONS: async () => ({ define: { MARKER: '"browser-marker"' } }),
      };`,
      "src/[index].js": `import f from "fastify"; export default () => MARKER + typeof f;`,
      "src/a/b/[...path].jsx": `export default () => <div />;`,
      "src/index.js": `console.log(MARKER);`,
      "src/helper.js": `not an entry point (`,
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
      assert.match(
        readFileSync(join(dir, "dist", ".jeasx.manifest.js"), "utf8"),
        /"\/a\/b\/\[\.\.\.path\]":"dist\/a\/b\/\[\.\.\.path\]\.js"/,
      );
    } finally {
      removeProject(dir);
    }
  });

  test("uses the common ancestor of entry points as root and skips empty entry points", () => {
    const dir = createProject({ "src/pages/x/[index].js": `export default () => "x";` });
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
      "src/routes/[index].ts": `export default () => "home";`,
      "src/routes/api/[items].ts": `export default () => [];`,
      "src/index.ts": `console.log("browser");`,
      "src/css/index.css": `body { margin: 0 }`,
    });
    try {
      assert.equal(build(dir).status, 0);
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

  test("matches folders starting with a dot", () => {
    const dir = createProject({
      "src/.well-known/[test].js": `export default () => "well-known";`,
      "src/.well-known/index.js": `console.log("browser");`,
      "src/a/[b].js": `export default () => "b";`,
      "src/a/index.js": `console.log("browser");`,
    });
    try {
      const result = build(dir);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      for (const file of ["[test].js", "index.js"]) {
        assert.ok(existsSync(join(dir, "dist", ".well-known", file)), result.stdout);
      }
      assert.equal(inject(dir, [{ url: "/.well-known/test" }])[0].body, "well-known");
    } finally {
      removeProject(dir);
    }
  });

  test("entry points without * are files, and missing ones fail the build", () => {
    const config = (entrypoint) =>
      `export default { BUN_SERVER_OPTIONS: () => ({ entrypoints: ["${entrypoint}"] }) };`;
    const dir = createProject({
      "jeasx.config.js": config("src/[index].js"),
      "src/[index].js": `export default () => "route";`,
      // Matches "[index]" as a glob.
      "src/i.js": `export default () => "wrong";`,
    });
    try {
      const result = build(dir);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.ok(existsSync(join(dir, "dist", "[index].js")), result.stdout);
      assert.equal(existsSync(join(dir, "dist", "i.js")), false);

      writeFileSync(join(dir, "jeasx.config.js"), config("src/missing.js"));
      const failed = build(dir);
      assert.equal(failed.status, 1, failed.stdout + failed.stderr);
      assert.match(failed.stdout + failed.stderr, /src\/missing\.js/);
    } finally {
      removeProject(dir);
    }
  });

  test("assets keep their folder by default, naming replaces the defaults", () => {
    const dir = createProject({
      "src/index.js": `import logo from "./img/logo.png"; console.log(logo);`,
      "src/img/logo.png": "png",
    });
    const outputs = () =>
      readdirSync(join(dir, "dist"), { recursive: true })
        .map((file) => file.replaceAll("\\", "/").replace(/-[a-z0-9]{8}\./, "-HASH."))
        .filter((file) => /^[^.].*\.(js|png)$/.test(file))
        .sort();
    try {
      assert.equal(build(dir).status, 0);
      assert.deepEqual(outputs(), ["img/logo-HASH.png", "index.js"]);

      writeFileSync(
        join(dir, "jeasx.config.js"),
        `export default {
          BUN_BROWSER_OPTIONS: () => ({
            naming: { entry: "[dir]/[name].min.[ext]", asset: "assets/[name].[ext]" },
          }),
        };`,
      );
      assert.equal(build(dir).status, 0);
      assert.deepEqual(outputs(), ["assets/logo.png", "index.min.js"]);
    } finally {
      removeProject(dir);
    }
  });

  test("NODE_ENV and the JSX runtime match the mode", async () => {
    const dir = createProject({
      "src/[index].jsx": `export default () => <p>{process.env.NODE_ENV}</p>;`,
      "src/index.jsx": `console.log(process.env.NODE_ENV, <p />);`,
    });
    const read = (file) => readFileSync(join(dir, "dist", file), "utf8");
    const render = (env) => inject(dir, [{ url: "/" }], env)[0].body;
    try {
      const result = build(dir);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(read("index.js"), /console\.log\("production"/);
      assert.match(read("[index].js"), /jsx-async-runtime\/jsx-runtime/);
      // Replaced by the build, so it doesn't depend on the environment.
      assert.equal(render({}), "<p>production</p>");

      const dev = await startDev(dir, BUN);
      try {
        assert.match(read("index.js"), /console\.log\("development"/);
        assert.match(read("index.js"), /jsxDEV\(/);
        assert.match(read("[index].js"), /jsx-async-runtime\/jsx-dev-runtime/);
        assert.equal(render({ NODE_ENV: "development" }), "<p>development</p>");
      } finally {
        await dev.stop();
      }
    } finally {
      removeProject(dir);
    }
  });

  test("NODE_ENV is read at runtime on the server if it's kept via define", () => {
    const dir = createProject({
      // The example of the changelog.
      "jeasx.config.js": `export default {
        BUN_SERVER_OPTIONS: () => ({
          define: { "process.env.NODE_ENV": "process.env.NODE_ENV" },
        }),
      };`,
      "src/[index].js": `export default () => String(process.env.NODE_ENV);`,
      "src/index.js": `console.log(process.env.NODE_ENV);`,
    });
    try {
      const result = build(dir);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      for (const env of ["production", "staging"]) {
        assert.equal(inject(dir, [{ url: "/" }], { NODE_ENV: env })[0].body, env);
      }
      assert.match(readFileSync(join(dir, "dist", "index.js"), "utf8"), /"production"/);
    } finally {
      removeProject(dir);
    }
  });

  test("dev rebuilds once for a burst of changes and picks up new folders", async () => {
    const dir = createProject({ "src/[index].js": `export default () => "v0";` });
    const child = spawn(BUN, ["--no-env-file", join(ROOT, "cli.js"), "dev"], {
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
      writeFileSync(join(dir, "src", "added", "[index].js"), `export default () => "added";`);
      await waitFor(() => existsSync(join(dir, "dist", "added", "[index].js")));
    } finally {
      child.kill("SIGTERM");
      if (child.exitCode === null) await once(child, "exit");
      removeProject(dir);
    }
  });

  test("dev rebuilds once if an imported file outside of src changes", async () => {
    const dir = createProject({
      "src/[index].js": `import value from "../lib/server.js"; export default () => value;`,
      "src/index.js": `import value from "../lib/browser.js"; console.log(value);`,
      "lib/server.js": `export default (`,
      "lib/browser.js": `export default "browser-1";`,
      "lib/unused.js": `export default "unused-1";`,
    });
    const change = (file, content) => writeFileSync(join(dir, file), content);
    const built = (file, text) => readFileSync(join(dir, "dist", file), "utf8").includes(text);
    let dev;
    try {
      dev = await startDev(dir, BUN);
      const builds = () => dev.count(/Done in/g);
      // Files which are broken from the start are watched, too.
      assert.equal(dev.count(/Failed in/g), 1, dev.output());
      change("lib/server.js", `export default "server-1";`);
      await dev.waitFor(() => builds() > 0 && built("[index].js", "server-1"));
      await dev.settle();
      const before = builds();

      change("lib/server.js", `export default "server-2";`);
      await dev.waitFor(() => built("[index].js", "server-2"));
      await dev.settle();
      assert.equal(builds(), before + 1, dev.output());

      change("lib/browser.js", `export default "browser-2";`);
      await dev.waitFor(() => built("index.js", "browser-2"));
      await dev.settle();
      assert.equal(builds(), before + 2, dev.output());

      // Files which aren't imported don't trigger a build.
      change("lib/unused.js", `export default "unused-2";`);
      await dev.settle();
      assert.equal(builds(), before + 2, dev.output());
    } finally {
      await dev?.stop();
      removeProject(dir);
    }
  });

  test("dev ignores files written with the same content, e.g. generated by a plugin", async () => {
    const dir = createProject({
      "jeasx.config.js": `import { writeFileSync } from "node:fs";
        const generate = () => writeFileSync("src/generated.js", "export default 1;");
        export default {
          BUN_SERVER_OPTIONS: () => ({
            plugins: [{ name: "generate", setup: (build) => build.onStart(generate) }],
          }),
        };`,
      "src/[index].js": `export default () => "v1";`,
    });
    const route = `export default () => "v2";`;
    let dev;
    try {
      dev = await startDev(dir, BUN);
      writeFileSync(join(dir, "src", "[index].js"), route);
      await dev.waitFor(() => /v2/.test(readFileSync(join(dir, "dist", "[index].js"), "utf8")));
      // Fails if each build triggers the next one.
      await dev.settle();
      const before = dev.output();
      writeFileSync(join(dir, "src", "[index].js"), route);
      await dev.settle();
      assert.equal(dev.output(), before);
    } finally {
      await dev?.stop();
      removeProject(dir);
    }
  });

  test("dev deletes outputs which aren't written anymore", async () => {
    const dir = createProject({
      "src/[index].js": `import logo from "./logo.png"; export default () => logo;`,
      "src/[old].js": `export default () => "old";`,
      "src/index.js": `import logo from "./logo.png"; console.log(logo);`,
      "src/logo.png": "png",
    });
    const outputs = () =>
      readdirSync(join(dir, "dist"))
        .map((file) => file.replace(/^logo-.+\.png$/, "logo.png"))
        .filter((file) => !file.startsWith("."))
        .sort();
    let dev;
    try {
      dev = await startDev(dir, BUN);
      assert.deepEqual(outputs(), ["[index].js", "[old].js", "index.js", "logo.png"]);

      rmSync(join(dir, "src", "[old].js"));
      await dev.waitFor(() => !outputs().includes("[old].js"));
      await dev.settle();
      assert.deepEqual(outputs(), ["[index].js", "index.js", "logo.png"]);

      // The last browser entry is gone, but the server still uses the asset.
      rmSync(join(dir, "src", "index.js"));
      await dev.waitFor(() => !outputs().includes("index.js"));
      await dev.settle();
      assert.deepEqual(outputs(), ["[index].js", "logo.png"]);

      rmSync(join(dir, "src", "[index].js"));
      await dev.waitFor(() => outputs().length === 0);
    } finally {
      await dev?.stop();
      removeProject(dir);
    }
  });

  test("dev starts despite a plugin failing in onEnd", async () => {
    const dir = createProject({
      "jeasx.config.js": `export default {
        BUN_BROWSER_OPTIONS: () => ({
          plugins: [{ name: "fail", setup: (build) => build.onEnd(() => { throw new Error("onEnd failed"); }) }],
        }),
      };`,
      "src/[index].js": `export default () => "x";`,
      "src/index.js": `console.log("browser");`,
    });
    let dev;
    try {
      dev = await startDev(dir, BUN);
      assert.match(dev.output(), /onEnd failed/);
      assert.equal(dev.count(/Failed in/g), 1, dev.output());
    } finally {
      await dev?.stop();
      removeProject(dir);
    }
  });

  test("builds of Bun and esbuild run on both Node and Bun", () => {
    const files = {
      "src/[index].jsx": `export default ({ request }) => <p>{process.versions.bun ? "bun" : "node"} {request.path}</p>;`,
      "src/index.js": `console.log("browser");`,
      "public/robots.txt": "robots",
    };
    for (const [bundler, server] of [
      [BUN, NODE],
      [NODE, BUN],
    ]) {
      const dir = createProject(files);
      try {
        const result = cli(dir, ["build"], { runtime: bundler });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        const [page, browser, robots] = inject(
          dir,
          [{ url: "/" }, { url: "/index.js" }, { url: "/robots.txt" }],
          {},
          server,
        );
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
      "jeasx.config.js": `export default {
        ESBUILD_BROWSER_OPTIONS: () => ({ define: { "process.env.PUBLIC_API": '"public-value"' } }),
        BUN_BROWSER_OPTIONS: () => ({ define: { "process.env.PUBLIC_API": '"public-value"' } }),
      };`,
      "src/[index].js": `export default () => process.env.SECRET;`,
      "src/index.js": `console.log(process.env.SECRET, process.env.PUBLIC_API);`,
    });
    try {
      assert.equal(build(dir).status, 0);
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
      "src/[index].jsx": `export default () => <p>extended</p>;`,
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

  test("reports errors of both builds, and those of shared files only once", () => {
    const dir = createProject({
      "src/[index].js": `import "./shared.js"; import "./server.js";`,
      "src/index.js": `import "./shared.js"; import "./browser.js";`,
      "src/shared.js": `export default (`,
      "src/server.js": `export default (`,
      "src/browser.js": `export default (`,
    });
    try {
      const result = build(dir);
      assert.equal(result.status, 1);
      const output = result.stdout + result.stderr;
      for (const file of ["shared.js", "server.js", "browser.js"]) {
        assert.equal(output.split(`${file}:1:`).length - 1, 1, output);
      }
    } finally {
      removeProject(dir);
    }
  });

  test("fails on build errors", () => {
    const dir = createProject({ "src/[index].js": `export default (` });
    try {
      const result = build(dir);
      assert.equal(result.status, 1);
      assert.match(result.stdout, /Failed in/);
    } finally {
      removeProject(dir);
    }
  });

  test("build runs the Bun bundler in a child process if JEASX_BUNDLER=bun", () => {
    const dir = createProject({
      "src/[index].js": `export default () => "x";`,
      "src/index.js": `console.log("browser");`,
    });
    try {
      // Force Node, so the CLI has to spawn the Bun bundler as a child process.
      const result = cli(dir, ["build"], { runtime: NODE, env: { JEASX_BUNDLER: "bun" } });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /Bundling with Bun v/);
      assert.ok(existsSync(join(dir, "dist", "[index].js")));
      assert.ok(existsSync(join(dir, "dist", "index.js")));
    } finally {
      removeProject(dir);
    }
  });

  test("build fails if the child bundler fails", () => {
    const dir = createProject({ "src/[index].js": `export default (` });
    try {
      const result = cli(dir, ["build"], { runtime: NODE, env: { JEASX_BUNDLER: "bun" } });
      assert.equal(result.status, 1, result.stdout + result.stderr);
    } finally {
      removeProject(dir);
    }
  });

  test("dev starts the server after the first build and stops the bundler when the CLI is killed", async () => {
    const dir = createProject({ "src/[index].js": `export default () => "x";` });
    let dev;
    try {
      dev = await startDev(dir, NODE, { JEASX_BUNDLER: "bun" });
      assert.match(dev.output(), /Bundling with Bun v/);
      assert.ok(existsSync(join(dir, "dist", "[index].js")));
      // A killed CLI can't close the IPC channel gracefully; the bundler must notice
      // that its parent is gone and stop watching. Its stdio is inherited from the CLI,
      // so the pipes reach EOF only when the bundler exits, too.
      dev.child.kill("SIGKILL");
      await once(dev.child, "exit");
      if (!dev.child.stdout.closed) {
        await Promise.race([
          once(dev.child.stdout, "close"),
          sleep(5000).then(() => assert.fail(`bundler still running:\n${dev.output()}`)),
        ]);
      }
    } finally {
      await dev?.stop();
      removeProject(dir);
    }
  });

  test("watch mode notifies the parent after the first build and exits on disconnect", async () => {
    const dir = createProject({ "src/[index].js": `export default () => "x";` });
    const child = spawn(BUN, ["--no-env-file", join(ROOT, "bundle-bun.js")], {
      cwd: dir,
      env: cleanEnv({ NODE_ENV: "development" }),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    try {
      const [message] = await Promise.race([
        once(child, "message"),
        once(child, "exit").then(([code]) =>
          assert.fail(`bundler exited before notifying the parent (${code}):\n${output}`),
        ),
        sleep(10000).then(() => assert.fail(`no "ready" message:\n${output}`)),
      ]);
      assert.equal(message, "ready");
      child.disconnect();
      await Promise.race([
        once(child, "exit"),
        sleep(5000).then(() => assert.fail(`bundler didn't exit after disconnect:\n${output}`)),
      ]);
    } finally {
      child.kill("SIGKILL");
      removeProject(dir);
    }
  });
});
