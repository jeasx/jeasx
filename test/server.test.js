import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  cleanEnv,
  cli,
  createProject,
  inject,
  removeProject,
  ROOT,
  runtimeFlags,
} from "./support/helpers.js";

let nextPort = 31000 + (process.pid % 1000) * 2;

/** Starts the cli with a command and returns the process and a fetch helper. */
async function startServer(dir, command, env = {}) {
  const port = nextPort++;
  const child = spawn(process.execPath, [...runtimeFlags(), join(ROOT, "cli.js"), command], {
    cwd: dir,
    env: cleanEnv({ PORT: String(port), ...env }),
    stdio: "pipe",
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const host = env.HOST || "localhost";
  const url = (path) => `http://${host.includes(":") ? `[${host}]` : host}:${port}${path}`;
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(url("/"));
      return { child, url, output: () => output };
    } catch {
      if (child.exitCode !== null) break;
      await sleep(100);
    }
  }
  child.kill("SIGKILL");
  throw new Error(`server didn't start:\n${output}`);
}

/** Starts the cli without waiting for the server, e.g. to send signals while it is booting. */
function spawnCli(dir, command, env = {}) {
  const child = spawn(process.execPath, [...runtimeFlags(), join(ROOT, "cli.js"), command], {
    cwd: dir,
    env: cleanEnv({ PORT: "0", HOST: "127.0.0.1", ...env }),
    stdio: "pipe",
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const exit = new Promise((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
  const waitForOutput = async (text) => {
    for (let i = 0; i < 100 && !output.includes(text); i++) await sleep(50);
    assert.ok(output.includes(text), output);
  };
  return { child, exit, waitForOutput, output: () => output };
}

describe("servers", () => {
  test("start serves the build and shuts down gracefully on SIGINT and SIGTERM", async () => {
    const dir = createProject({ "src/[index].js": `export default () => "started";` });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      for (const signal of ["SIGTERM", "SIGINT"]) {
        const server = await startServer(dir, "start", { HOST: "127.0.0.1" });
        const response = await fetch(server.url("/"));
        assert.equal(await response.text(), "started");
        server.child.kill(signal);
        const [code] = await once(server.child, "exit");
        assert.equal(code, 0, server.output());
      }
    } finally {
      removeProject(dir);
    }
  });

  test("start listens on all interfaces by default", async () => {
    const dir = createProject({ "src/[index].js": `export default () => "ipv4";` });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const server = await startServer(dir, "start", { HOST: "" });
      try {
        assert.equal(
          await (await fetch(server.url("/").replace("localhost", "127.0.0.1"))).text(),
          "ipv4",
        );
      } finally {
        server.child.kill("SIGTERM");
        await once(server.child, "exit");
      }
    } finally {
      removeProject(dir);
    }
  });

  test("dev builds, serves from localhost and rebuilds on changes", async () => {
    const dir = createProject({
      "dist/stale.txt": "stale",
      ".env.development": "GREETING=dev-env",
      "src/[index].js": `export default () => "v1 " + process.env.NODE_ENV + " " + process.env.GREETING;`,
    });
    let server;
    try {
      server = await startServer(dir, "dev");
      assert.equal(await (await fetch(server.url("/"))).text(), "v1 development dev-env");
      // dist is cleaned before the first build.
      assert.equal(existsSync(join(dir, "dist", "stale.txt")), false);
      writeFileSync(join(dir, "src", "[index].js"), `export default () => "v2";`);
      writeFileSync(join(dir, "src", "[new].js"), `export default () => "new";`);
      let body;
      for (let i = 0; i < 50; i++) {
        body = [
          await (await fetch(server.url("/"))).text(),
          await (await fetch(server.url("/new"))).text(),
        ];
        if (body[0] === "v2" && body[1] === "new") break;
        await sleep(100);
      }
      assert.deepEqual(body, ["v2", "new"]);
      // The bundler is announced.
      assert.match(
        server.output(),
        process.versions.bun ? /Bundling with Bun/ : /Bundling with esbuild/,
      );
      // The server stops cleanly while the bundler is watching.
      server.child.kill("SIGTERM");
      const [code, signal] = await once(server.child, "exit");
      assert.deepEqual([code, signal], [0, null], server.output());
      server = undefined;
    } finally {
      server?.child.kill("SIGTERM");
      if (server) await once(server.child, "exit");
      removeProject(dir);
    }
  });

  test("dev starts despite build errors and serves the route once it is fixed", async () => {
    const dir = createProject({ "src/[index].js": `export default (` });
    let server;
    try {
      server = await startServer(dir, "dev");
      assert.equal((await fetch(server.url("/"))).status, 404);
      writeFileSync(join(dir, "src", "[index].js"), `export default () => "fixed";`);
      let body;
      for (let i = 0; i < 50 && body !== "fixed"; i++) {
        await sleep(100);
        body = await (await fetch(server.url("/"))).text();
      }
      assert.equal(body, "fixed");
    } finally {
      server?.child.kill("SIGTERM");
      if (server) await once(server.child, "exit");
      removeProject(dir);
    }
  });

  test("long-lived streams are cancelled when the client disconnects (server-sent events)", async () => {
    const dir = createProject({
      "src/[events].js": `export default ({ reply }) => {
        reply.type("text/event-stream");
        let timer;
        return new ReadableStream({
          start(c) {
            const push = () => c.enqueue(new TextEncoder().encode("data: tick\\n\\n"));
            push();
            timer = setInterval(push, 20);
          },
          cancel() { clearInterval(timer); globalThis.cancelled = true; },
        });
      };`,
      "src/[cancelled].js": `export default () => String(globalThis.cancelled === true);`,
    });
    let server;
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      server = await startServer(dir, "start", { HOST: "127.0.0.1" });
      const controller = new AbortController();
      const response = await fetch(server.url("/events"), { signal: controller.signal });
      assert.equal(response.headers.get("content-type"), "text/event-stream");
      const reader = response.body.getReader();
      const { value } = await reader.read();
      assert.match(new TextDecoder().decode(value), /^data: tick/);
      assert.equal(await (await fetch(server.url("/cancelled"))).text(), "false");
      controller.abort();
      let cancelled;
      for (let i = 0; i < 50 && cancelled !== "true"; i++) {
        await sleep(20);
        cancelled = await (await fetch(server.url("/cancelled"))).text();
      }
      assert.equal(cancelled, "true");
    } finally {
      server?.child.kill("SIGTERM");
      if (server) await once(server.child, "exit");
      removeProject(dir);
    }
  });

  test("file streams are destroyed when a route answers instead of the file", () => {
    const dir = createProject({
      "public/file.txt": "file",
      // The guard answers instead of the file and keeps a reference to it.
      "src/[...guard].js": `export default function ({ request, reply }) {
        if (request.path === "/file.txt") {
          globalThis.unsentFile = reply.file;
          return "guarded";
        }
      };`,
      // Wait briefly, so the response of the previous request has been closed.
      "src/[destroyed].js": `export default async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return String(globalThis.unsentFile?.stream.destroyed);
      };`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const responses = inject(dir, [{ url: "/file.txt" }, { url: "/destroyed" }]);
      assert.deepEqual(
        responses.map((r) => r.body),
        ["guarded", "true"],
      );
    } finally {
      removeProject(dir);
    }
  });

  test("file streams are destroyed when a guard drops or replaces the file", () => {
    const dir = createProject({
      "public/dropped.txt": "file",
      "public/replaced.txt": "file",
      "src/[...guard].js": `import { Readable } from "node:stream";
        export default ({ request, reply }) => {
          if (!reply.file) return;
          (globalThis.streams ??= []).push(reply.file.stream);
          reply.file = request.path === "/replaced.txt"
            ? { ...reply.file, stream: Readable.from(["FILE"]) }
            : undefined;
        };`,
      // Wait briefly, so the responses of the previous requests have been closed.
      "src/[destroyed].js": `export default async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        return globalThis.streams.map((stream) => stream.destroyed);
      };`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const responses = inject(
        dir,
        ["/dropped.txt", "/replaced.txt", "/destroyed"].map((url) => ({ url })),
      );
      assert.deepEqual(
        responses.map((r) => [r.statusCode, r.body]),
        [
          [404, ""],
          [200, "FILE"],
          [200, "[true,true]"],
        ],
      );
    } finally {
      removeProject(dir);
    }
  });

  for (const http2 of [false, true]) {
    test(`file streams are destroyed when the client is gone early (HTTP/${http2 ? 2 : 1})`, () => {
      const dir = createProject({
        "jeasx.config.js": `import { once } from "node:events";
          export default {
            FASTIFY_SERVER_OPTIONS: () => (${JSON.stringify(http2 ? { http2 } : {})}),
            FASTIFY_SERVER: (fastify) => fastify.addHook("preHandler", async (request, reply) => {
              (reply.raw.stream ?? request.raw.socket).destroy();
              // Before the file is looked up, otherwise while it is looked up.
              if (request.path === "/before.txt") await once(reply.raw, "close");
            }),
          };`,
        "public/before.txt": "file",
        "public/during.txt": "file",
        // The guard answers instead of the file, so nobody reads its stream.
        "src/[...guard].js": `export default ({ reply }) => {
          (globalThis.streams ??= []).push(reply.file.stream);
          return "guarded";
        };`,
        "client.js": `import { get } from "node:http";
          import { connect } from "node:http2";
          const { default: server } = await import(${JSON.stringify(join(ROOT, "serverless.js"))});
          const origin = await server.listen({ host: "127.0.0.1", port: 0 });
          const session = ${http2} && connect(origin);
          for (const path of ["/before.txt", "/during.txt"]) {
            const request = session ? session.request({ ":path": path }) : get(origin + path);
            await new Promise((resolve) => request.on("error", () => {}).on("close", resolve));
          }
          // The server handles the requests although their client is gone.
          const destroyed = () => (globalThis.streams ?? []).map((stream) => stream.destroyed);
          for (let i = 0; i < 100 && String(destroyed()) !== "true,true"; i++) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          console.log(JSON.stringify(destroyed()));
          process.exit();`,
      });
      try {
        assert.equal(cli(dir, ["build"]).status, 0);
        const { stdout, stderr } = spawnSync(process.execPath, ["client.js"], {
          cwd: dir,
          env: cleanEnv(),
          encoding: "utf8",
        });
        assert.equal(stdout.trim(), "[true,true]", stderr);
      } finally {
        removeProject(dir);
      }
    });
  }

  // File permissions don't apply to root and on Windows.
  const skip = process.platform === "win32" || process.getuid() === 0;
  test("files failing to open while a guard is running don't crash the server", { skip }, () => {
    const dir = createProject({
      "public/locked.txt": "file",
      "src/[...guard].js": `export default async ({ request }) => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (request.query.answer) return "guarded";
      };`,
      "src/[index].js": `export default () => "home";`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      chmodSync(join(dir, "public", "locked.txt"), 0o000);
      for (const env of [{}, { NODE_ENV: "development" }]) {
        const [file, guarded, home] = inject(
          dir,
          ["/locked.txt", "/locked.txt?answer=1", "/"].map((url) => ({ url })),
          env,
        );
        assert.equal(file.statusCode, 500);
        assert.deepEqual([guarded.statusCode, guarded.body], [200, "guarded"]);
        assert.deepEqual([home.statusCode, home.body], [200, "home"]);
      }
    } finally {
      removeProject(dir);
    }
  });

  test("serverless.js can be used by other servers, e.g. as a Vercel function", async () => {
    const dir = createProject({
      "src/[index].js": `export default ({ request }) => "serverless " + request.path;`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      writeFileSync(
        join(dir, "vercel.js"),
        `import { createServer } from "node:http";
        import serverless from ${JSON.stringify(join(ROOT, "serverless.js"))};
        await serverless.ready();
        const server = createServer((req, res) => serverless.server.emit("request", req, res));
        server.listen(0, "127.0.0.1", async () => {
          const response = await fetch("http://127.0.0.1:" + server.address().port + "/?q=1");
          console.log(response.status + " " + (await response.text()));
          server.close();
          await serverless.close();
        });`,
      );
      const child = spawn(process.execPath, ["vercel.js"], {
        cwd: dir,
        env: cleanEnv(),
        stdio: "pipe",
      });
      let output = "";
      child.stdout.on("data", (d) => (output += d));
      child.stderr.on("data", (d) => (output += d));
      const [code] = await once(child, "exit");
      assert.equal(code, 0, output);
      assert.equal(output.trim(), "200 serverless /");
    } finally {
      removeProject(dir);
    }
  });

  test("dev starts in a project without src", async () => {
    const dir = createProject({});
    let server;
    try {
      server = await startServer(dir, "dev");
      assert.equal((await fetch(server.url("/"))).status, 404);
      assert.ok(existsSync(join(dir, "src")));
    } finally {
      server?.child.kill("SIGTERM");
      if (server) await once(server.child, "exit");
      removeProject(dir);
    }
  });

  test("signals received while the server is booting are handled", async () => {
    // onReady hooks run within listen(), after start.js registered its signal handlers.
    const dir = createProject({
      "jeasx.config.js": `export default {
        FASTIFY_SERVER: (fastify) => fastify.addHook("onReady", async () => {
          console.log("booting");
          await new Promise((r) => setTimeout(r, 1000));
        }),
      };`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const server = spawnCli(dir, "start");
      await server.waitForOutput("booting");
      server.child.kill("SIGTERM");
      // Unhandled, SIGTERM would kill the process (signal "SIGTERM").
      assert.deepEqual(await server.exit, { code: 0, signal: null }, server.output());
    } finally {
      removeProject(dir);
    }
  });

  test("a failing shutdown is logged and exits with status 1", async () => {
    const dir = createProject({
      "jeasx.config.js": `export default {
        FASTIFY_SERVER: (fastify) => fastify
          .addHook("onReady", async () => console.log("ready"))
          .addHook("onClose", async () => { throw new Error("close failed"); }),
      };`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const server = spawnCli(dir, "start");
      await server.waitForOutput("ready");
      server.child.kill("SIGTERM");
      assert.deepEqual(await server.exit, { code: 1, signal: null });
      assert.match(server.output(), /close failed/);
      // Logged, not a crash from an unhandled rejection (which ends with the runtime version).
      assert.doesNotMatch(server.output(), /(Node\.js|Bun) v\d/);
    } finally {
      removeProject(dir);
    }
  });

  test("a second Ctrl+C kills a hanging shutdown", async () => {
    // The open timer keeps the process alive, so the shutdown really hangs.
    const dir = createProject({
      "jeasx.config.js": `export default {
        FASTIFY_SERVER: (fastify) => fastify
          .addHook("onReady", async () => console.log("ready"))
          .addHook("onClose", () => new Promise(() => setInterval(() => {}, 1000))),
      };`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const server = spawnCli(dir, "start");
      await server.waitForOutput("ready");
      server.child.kill("SIGINT");
      await sleep(300);
      assert.equal(server.child.exitCode, null, "the first Ctrl+C waits for the shutdown");
      server.child.kill("SIGINT");
      assert.deepEqual(await server.exit, { code: null, signal: "SIGINT" });
    } finally {
      removeProject(dir);
    }
  });

  test("pages are streamed: everything above a slow component arrives first", async () => {
    const dir = createProject({
      "src/[index].jsx": `async function Slow() {
          await new Promise((r) => setTimeout(r, 500));
          return <p>slow</p>;
        }
        export default () => <main><h1>header</h1><Slow /></main>;`,
    });
    let server;
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      server = await startServer(dir, "start", { HOST: "127.0.0.1" });
      const start = performance.now();
      const reader = (await fetch(server.url("/"))).body
        .pipeThrough(new TextDecoderStream())
        .getReader();
      const first = await reader.read();
      const firstAt = performance.now() - start;
      let rest = "";
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
        rest += chunk.value;
      assert.equal(first.value, "<main><h1>header</h1>");
      assert.ok(firstAt < 400, `first chunk after ${firstAt} ms`);
      assert.equal(rest, "<p>slow</p></main>");
    } finally {
      server?.child.kill("SIGTERM");
      if (server) await once(server.child, "exit");
      removeProject(dir);
    }
  });

  test("async generators are stopped when the client disconnects", async () => {
    const dir = createProject({
      "src/[index].jsx": `async function* Rows() {
          try {
            for (let i = 0; ; i++) {
              await new Promise((r) => setTimeout(r, 10));
              yield <li>{i}</li>;
            }
          } finally {
            globalThis.cursorClosed = true;
          }
        }
        export default () => <ul><Rows /></ul>;`,
      "src/[closed].js": `export default () => String(globalThis.cursorClosed === true);`,
    });
    let server;
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      server = await startServer(dir, "start", { HOST: "127.0.0.1" });
      const controller = new AbortController();
      const reader = (await fetch(server.url("/"), { signal: controller.signal })).body.getReader();
      await reader.read();
      assert.equal(await (await fetch(server.url("/closed"))).text(), "false");
      controller.abort();
      let closed;
      for (let i = 0; i < 50 && closed !== "true"; i++) {
        await sleep(20);
        closed = await (await fetch(server.url("/closed"))).text();
      }
      assert.equal(closed, "true");
    } finally {
      server?.child.kill("SIGTERM");
      if (server) await once(server.child, "exit");
      removeProject(dir);
    }
  });

  test("logging is off unless the logger is configured", async () => {
    const files = {
      "src/[index].js": `export default ({ request }) => {
          request.log.info("info from route");
          throw new Error("route failed");
        };`,
    };
    for (const [config, logged] of [
      ["export default {};", false],
      ["export default { FASTIFY_SERVER_OPTIONS: () => ({ logger: { level: 'info' } }) };", true],
    ]) {
      const dir = createProject({ ...files, "jeasx.config.js": config });
      let server;
      try {
        assert.equal(cli(dir, ["build"]).status, 0);
        server = await startServer(dir, "start", { HOST: "127.0.0.1" });
        assert.equal((await fetch(server.url("/"))).status, 500);
        server.child.kill("SIGTERM");
        await once(server.child, "exit");
        const output = server.output();
        assert.equal(/info from route/.test(output), logged, output);
        assert.equal(/route failed/.test(output), logged, output);
        server = undefined;
      } finally {
        server?.child.kill("SIGTERM");
        if (server) await once(server.child, "exit");
        removeProject(dir);
      }
    }
  });

  test("the production server doesn't start without the manifest", () => {
    const dir = createProject({ "src/[index].js": `export default () => "x";` });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      rmSync(join(dir, "dist", ".jeasx.manifest.js"));
      const result = spawnSync(
        process.execPath,
        [...runtimeFlags(), join(ROOT, "cli.js"), "start"],
        {
          cwd: dir,
          env: cleanEnv({ PORT: "0", HOST: "127.0.0.1" }),
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /\.jeasx\.manifest\.js/);
    } finally {
      removeProject(dir);
    }
  });
});
