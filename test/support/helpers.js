import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Node, even when the tests run with Bun (e.g. for esbuild specific tests). */
export const NODE = process.versions.bun ? "node" : process.execPath;

/** Bun, even when the tests run with Node; HAS_BUN tells if it is installed. */
export const BUN = process.versions.bun ? process.execPath : process.env.BUN || "bun";
export const HAS_BUN = spawnSync(BUN, ["--version"]).status === 0;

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
 * @param {{ env?: Record<string, string>, runtime?: string }} [options]
 */
export function cli(dir, args, { env, runtime = process.execPath } = {}) {
  return spawnSync(runtime, [join(ROOT, "cli.js"), ...args], {
    cwd: dir,
    env: cleanEnv(env),
    encoding: "utf8",
  });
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
    [join(ROOT, "test", "support", "inject.js"), JSON.stringify(steps)],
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
