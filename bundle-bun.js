import { existsSync, readFileSync, watch, watchFile } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { styleText } from "node:util";
import env from "./env.js";

env();

const CWD = process.cwd();
const CONFIG = (await import(pathToFileURL(join(CWD, "jeasx.config.js")).href)).default;
const NODE_ENV_IS_DEVELOPMENT = process.env.NODE_ENV === "development";

// Max output files listed in the build summary.
const MAX_LISTED_OUTPUTS = process.stdout.rows ? Math.floor(process.stdout.rows / 2) : Infinity;

/** @type {import("bun").BuildConfig} */
const COMMON_OPTIONS = {
  outdir: "dist",
  publicPath: "/",
  naming: { asset: "[dir]/[name]-[hash].[ext]" },
  format: "esm",
  throw: false,
  minify: !NODE_ENV_IS_DEVELOPMENT,
};

const SERVER_CONFIG = await CONFIG.BUN_SERVER_OPTIONS?.();
const BROWSER_CONFIG = await CONFIG.BUN_BROWSER_OPTIONS?.();

// Bun.build always replaces "process.env.NODE_ENV" with "production", also in development. Like
// esbuild, keep it on the server, so it's read at runtime, and replace it with the actual mode in
// the browser. Unlike esbuild, "development" would also switch to the development JSX runtime.
// "naming" may also be a string, which can't be merged with the defaults.

/** @type {import("bun").BuildConfig} */
const SERVER_OPTIONS = {
  ...COMMON_OPTIONS,
  entrypoints: ["src/**/[[]*[]].*"],
  target: "node",
  packages: "external",
  ...SERVER_CONFIG,
  define: { "process.env.NODE_ENV": "process.env.NODE_ENV", ...SERVER_CONFIG?.define },
  jsx: { development: false, ...SERVER_CONFIG?.jsx },
  naming:
    typeof SERVER_CONFIG?.naming === "string"
      ? SERVER_CONFIG.naming
      : { ...COMMON_OPTIONS.naming, ...SERVER_CONFIG?.naming },
};

/** @type {import("bun").BuildConfig} */
const BROWSER_OPTIONS = {
  ...COMMON_OPTIONS,
  entrypoints: ["src/**/index.*"],
  target: "browser",
  packages: "bundle",
  ...BROWSER_CONFIG,
  define: {
    "process.env.NODE_ENV": JSON.stringify(NODE_ENV_IS_DEVELOPMENT ? "development" : "production"),
    ...BROWSER_CONFIG?.define,
  },
  jsx: { development: false, ...BROWSER_CONFIG?.jsx },
  naming:
    typeof BROWSER_CONFIG?.naming === "string"
      ? BROWSER_CONFIG.naming
      : { ...COMMON_OPTIONS.naming, ...BROWSER_CONFIG?.naming },
};

/**
 * Runs the server and the browser build and logs their errors, warnings and the result.
 */
async function buildAll() {
  const start = performance.now();
  const results = [await build(SERVER_OPTIONS), await build(BROWSER_OPTIONS)];
  const success = results.every((result) => result.success);
  // Both builds report the same error if a file used by both is broken, so log it only once.
  const logs = results.flatMap((result) => result.logs);
  new Map(logs.map((log) => [Bun.inspect(log), log])).forEach((log) => console.warn(log));
  if (success && !NODE_ENV_IS_DEVELOPMENT) {
    listOutputs(results.flatMap(({ outputs }) => outputs));
  }
  const duration = Math.round(performance.now() - start);
  console.info(
    success
      ? styleText("green", `⚡ Done in ${duration}ms`)
      : styleText("red", `✘ Failed in ${duration}ms`),
  );
  return { success, results };
}

/**
 * Runs a build for the files matching the entry points.
 * @param {import("bun").BuildConfig} options
 */
async function build(options) {
  const entrypoints = expandGlobs(options.entrypoints);
  // Unlike esbuild, Bun.build fails without entry points (e.g. a project without "src/**/index.*").
  if (entrypoints.length === 0) {
    return { success: true, logs: [], outputs: [], metafile: { inputs: {} } };
  }
  return Bun.build({
    // Like esbuild without "outbase", so both bundlers write the same paths to "dist". Bun's own
    // default differs and may nest the output in "dist/src". jeasx.config.js takes precedence.
    root: lowestCommonAncestor(entrypoints.map(dirname)),
    ...options,
    entrypoints,
    // Lists the input files, also CSS files imported by "@import" and files referenced by url().
    metafile: NODE_ENV_IS_DEVELOPMENT,
  }).catch((error) => {
    // Rejects despite "throw: false" if a plugin fails in "onEnd". Handle it like any other build
    // error, so the server still starts in development.
    return { success: false, logs: [error], outputs: [] };
  });
}

/**
 * Bun.build doesn't expand all globs itself. Like esbuild, also match folders starting with a dot,
 * e.g. "src/.well-known", and only treat paths with "*" as globs, so "src/[index].jsx" is a file,
 * and missing files are reported.
 * @param {string[]} paths
 */
function expandGlobs(paths) {
  return paths.flatMap((path) =>
    path.includes("*") ? [...new Bun.Glob(path).scanSync({ dot: true })] : path,
  );
}

/**
 * Returns the absolute path of the lowest common ancestor of the directories,
 * e.g. "/project/src" for ["src/a", "src/b/c"].
 * @param {string[]} dirs
 */
function lowestCommonAncestor(dirs) {
  // Resolved, as the "dirname" of a relative path never gets above ".", e.g. for "../shared".
  return dirs
    .map((dir) => resolve(dir))
    .reduce((ancestor, dir) => {
      while (relative(ancestor, dir).startsWith("..")) ancestor = dirname(ancestor);
      return ancestor;
    });
}

/**
 * Lists the largest outputs, like esbuild.
 * @param {import("bun").BuildArtifact[]} artifacts
 */
function listOutputs(artifacts) {
  // Both builds may write the same file, e.g. a shared asset.
  const outputs = [...new Map(artifacts.map((artifact) => [artifact.path, artifact])).values()];
  console.info();
  for (const { path, size } of outputs
    .toSorted((a, b) => b.size - a.size)
    .slice(0, MAX_LISTED_OUTPUTS)) {
    const kilobytes = `${(size / 1024).toFixed(1).padStart(10)}kb`;
    console.info(`  ${relative(CWD, path).padEnd(48)} ${styleText("cyan", kilobytes)}`);
  }
  if (outputs.length > MAX_LISTED_OUTPUTS) {
    console.info(`  ... and ${outputs.length - MAX_LISTED_OUTPUTS} more output files`);
  }
  console.info();
}

/**
 * Bun.build has no watch mode, so run both builds again if a file in "src" or an input file outside
 * of it changed. A single save often fires several events, so they are debounced, and builds never
 * run concurrently.
 */
async function buildAndWatch() {
  let outputs = new Set();
  let timer;
  let queue = Promise.resolve();
  const hashes = new Map();
  const outsideFiles = new Set();

  const rebuild = async () => {
    const { success, results } = await buildAll();
    results.flatMap(getInputFiles).filter(isOutside).forEach(watchOutsideFile);

    // Delete files written before, but not anymore, e.g. after a route was renamed. The outputs of
    // a failed build are unknown, so keep all files then.
    const written = new Set(results.flatMap((result) => result.outputs.map(({ path }) => path)));
    if (success) {
      for (const file of outputs.difference(written)) {
        await rm(file, { force: true });
      }
      outputs = written;
    } else {
      outputs = outputs.union(written);
    }
  };

  const onChange = (file) => {
    // Like esbuild, ignore files which were written with the same content. Otherwise, a plugin
    // which generates files in "src" triggers endless rebuilds. Folders and deleted files have no
    // hash.
    const hash = hashFile(file);
    if (hash !== undefined && hash === hashes.get(file)) {
      return;
    }
    hashes.set(file, hash);
    console.info(`Changed: ${file}`);
    clearTimeout(timer);
    timer = setTimeout(() => (queue = queue.then(rebuild).catch(console.error)), 50);
  };

  // Polls the file like esbuild, so it's still watched after it was replaced or deleted, as many
  // editors do when saving. Plugins may report inputs which aren't files.
  const watchOutsideFile = (file) => {
    if (!outsideFiles.has(file) && existsSync(file)) {
      outsideFiles.add(file);
      watchFile(file, { interval: 200 }, () => onChange(file));
    }
  };

  await rebuild();
  // The filename is null if the platform can't tell which file changed.
  watch("src", { recursive: true }, (_event, filename) => onChange(join("src", filename ?? "")));
}

/**
 * Returns the files read by a build, or those named in its errors, e.g. to notice when a broken
 * file is fixed. Normalized like the changed files, e.g. "\\" as separator on Windows.
 * @param {import("bun").BuildOutput} result
 */
function getInputFiles({ success, metafile, logs }) {
  return success
    ? Object.keys(metafile.inputs).map(normalize)
    : logs.flatMap(({ position }) => (position?.file ? relative(CWD, position.file) : []));
}

/** @param {string} file */
function isOutside(file) {
  return !file.startsWith(`src${sep}`) && !file.split(sep).includes("node_modules");
}

/** @param {string} file */
function hashFile(file) {
  try {
    return Bun.hash(readFileSync(file));
  } catch {
    return undefined;
  }
}

console.info(styleText("cyan", `Bundling with Bun v${Bun.version}`));

if (NODE_ENV_IS_DEVELOPMENT) {
  await buildAndWatch();
} else if (!(await buildAll()).success) {
  process.exit(1);
}
