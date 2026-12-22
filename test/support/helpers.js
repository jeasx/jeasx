import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Node, even when the tests run with Bun (e.g. for esbuild specific tests). */
export const NODE = process.versions.bun ? "node" : process.execPath;

/** Bun, even when the tests run with Node; HAS_BUN tells if it is installed. */
export const BUN = process.versions.bun ? process.execPath : process.env.BUN || "bun";
export const HAS_BUN = spawnSync(BUN, ["--version"]).status === 0;

/**
 * Flags to run Jeasx with the given runtime. Bun loads .env files on its own if it runs a file
 * directly, with other rules than env.js. "bun --bun run build" doesn't, so the tests disable it.
 * @param {string} [runtime]
 */
export function runtimeFlags(runtime = process.execPath) {
  return runtime === BUN ? ["--no-env-file"] : [];
}

export const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const TMP = join(ROOT, "test", ".tmp");

const TSCONFIG = JSON.stringify({
  compilerOptions: { jsx: "react-jsx", jsxImportSource: "jsx-async-runtime" },
});

/**
 * Creates a project inside the repository (so node_modules resolve) and returns its path.
 * @param {Record<string, string>} files
 * @param {string} [suffix] appended to the directory name, e.g. to test special characters
 */
export function createProject(files, suffix = "") {
  const dir = join(TMP, `${process.pid}-${Math.random().toString(36).slice(2)}${suffix}`);
  writeFiles(dir, { "jeasx.config.js": "export default {};", "tsconfig.json": TSCONFIG, ...files });
  return dir;
}

/** @param {string} dir @param {Record<string, string>} files */
export function writeFiles(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** @param {string} dir */
export function removeProject(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/**
 * Clean environment without NODE_ENV inherited from the test runner.
 * Variables passed as undefined are removed.
 */
export function cleanEnv(env = {}) {
  const result = { ...process.env, ...env };
  if (!("NODE_ENV" in env)) delete result.NODE_ENV;
  for (const key of Object.keys(result)) {
    if (key.startsWith("NODE_TEST") || key === "NODE_OPTIONS") delete result[key];
    // Keep output of child processes free of colors, so it can be compared as text.
    if (key === "FORCE_COLOR") delete result[key];
  }
  if (!("NO_COLOR" in env)) result.NO_COLOR = "1";
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete result[key];
  }
  return result;
}

/**
 * Runs the jeasx cli in the given project.
 * @param {string} dir
 * @param {string[]} args
 * @param {{ env?: Record<string, string>, runtime?: string, timeout?: number }} [options]
 * timeout in milliseconds kills the cli, e.g. if a build hangs; result.signal tells then.
 */
export function cli(dir, args, { env, runtime = process.execPath, timeout } = {}) {
  return spawnSync(runtime, [...runtimeFlags(runtime), join(ROOT, "cli.js"), ...args], {
    cwd: dir,
    env: cleanEnv(env),
    encoding: "utf8",
    timeout,
  });
}

/**
 * Starts "jeasx dev" in the given project and waits until it serves, so files are watched, too.
 * @param {string} dir
 * @param {string} runtime
 * @param {Record<string, string>} [env] additional environment variables
 */
export async function startDev(dir, runtime, env = {}) {
  const port = await freePort();
  const child = spawn(runtime, [...runtimeFlags(runtime), join(ROOT, "cli.js"), "dev"], {
    cwd: dir,
    env: cleanEnv({ PORT: String(port), HOST: "127.0.0.1", ...env }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const dev = {
    child,
    output: () => output,
    /** Number of matches in the output, e.g. of finished builds. */
    count: (regex) => [...output.matchAll(regex)].length,
    /** Waits until the condition is met, and fails with the output otherwise. */
    waitFor: async (condition) => {
      for (let i = 0; i < 80 && !condition(); i++) await sleep(50);
      assert.ok(condition(), `${condition}\n${output}`);
    },
    /** Waits until nothing is logged anymore, so all rebuilds are done. Fails if they never end. */
    settle: async () => {
      for (let i = 0; i < 10; i++) {
        const last = output;
        await sleep(300);
        if (last === output) return;
      }
      assert.fail(`still rebuilding:\n${output.slice(-1000)}`);
    },
    stop: async () => {
      child.kill("SIGTERM");
      if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    },
  };
  for (let i = 0; i < 80 && child.exitCode === null; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/`);
      return dev;
    } catch {
      await sleep(50);
    }
  }
  await dev.stop();
  throw new Error(`"jeasx dev" didn't start:\n${output}`);
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

/**
 * Injects requests into serverless.js loaded in a child process with the project as CWD.
 * A step may be a request (fastify inject options), { raw: true, url } for a real HTTP request,
 * { parallel: [requests] } for concurrent requests, { write: files } or { remove: paths } to change files.
 * @param {string} dir
 * @param {Array<object>} steps
 * @param {Record<string, string>} [env]
 * @param {string} [runtime] Node or Bun, to serve with another runtime than the tests run with
 * @returns {Array<{ statusCode: number, headers: Record<string, any>, body: string }>}
 */
export function inject(dir, steps, env = {}, runtime = process.execPath) {
  const result = spawnSync(
    runtime,
    [
      ...runtimeFlags(runtime),
      join(ROOT, "test", "support", "inject.js"),
      JSON.stringify(steps),
    ],
    { cwd: dir, env: cleanEnv(env), encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`inject failed (${result.status}):\n${result.stdout}\n${result.stderr}`);
  }
  return JSON.parse(result.stdout.trim().split("\n").pop());
}

/** Imports the manifest written by the build, bypassing the module cache. */
export async function readManifest(dir) {
  const url = pathToFileURL(join(dir, "dist", ".jeasx.manifest.js")).href;
  return (await import(`${url}?${Math.random()}`)).default;
}
