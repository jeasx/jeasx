import { existsSync, watch } from "node:fs";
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

/** @type {import("bun").BuildConfig} */
const SERVER_OPTIONS = {
  ...COMMON_OPTIONS,
  entrypoints: ["src/**/[[]*[]].*"],
  target: "node",
  packages: "external",
  ...SERVER_CONFIG,
  define: { "process.env.NODE_ENV": "process.env.NODE_ENV", ...SERVER_CONFIG?.define },
  jsx: { development: false, ...SERVER_CONFIG?.jsx },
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
};

/**
 * @typedef {object} Target
 * @property {import("bun").BuildConfig} options
 * @property {Set<string>} [inputs] Files read by the last build, unknown if it failed.
 * @property {Set<string>} outputs Files written by the last successful build.
 */

// "inputs" and "outputs" are only recorded in development.
/** @type {Target[]} */
const TARGETS = [
  { options: SERVER_OPTIONS, outputs: new Set() },
  { options: BROWSER_OPTIONS, outputs: new Set() },
];

/**
 * Builds a target and logs the result. A failed production build exits the process.
 * @param {Target} target
 */
async function build(target) {
  const start = performance.now();
  // Unknown until the build succeeds, so the target is rebuilt on every change until then.
  target.inputs = undefined;
  const entrypoints = expandGlobs(target.options.entrypoints);
  // Unlike esbuild, Bun.build fails without entry points (e.g. a project without "src/**/index.*").
  // Skip instead, but delete the outputs of entry points which were removed while watching.
  if (entrypoints.length === 0) {
    await updateOutputs(target, []);
    return;
  }
  const result = await Bun.build({
    // Like esbuild without "outbase", so both bundlers write the same paths to "dist". Bun's own
    // default differs and may nest the output in "dist/src". jeasx.config.js takes precedence.
    root: lowestCommonAncestor(entrypoints.map(dirname)),
    ...target.options,
    entrypoints,
    // Lists the input files, also CSS files imported by "@import" and files referenced by url().
    metafile: NODE_ENV_IS_DEVELOPMENT,
  }).catch((error) => {
    // Rejects despite "throw: false" if a plugin fails in "onEnd". Handle it like any other build
    // error, so the server still starts in development.
    return { success: false, logs: [error], outputs: [] };
  });
  result.logs.forEach((log) => console.warn(log));

  if (result.success && NODE_ENV_IS_DEVELOPMENT) {
    // Normalized like the changed files, e.g. "\\" as separator on Windows.
    target.inputs = new Set(Object.keys(result.metafile.inputs).map(normalize));
    await updateOutputs(target, result.outputs);
  } else if (result.success) {
    listOutputs(result.outputs);
  }

  const duration = Math.round(performance.now() - start);
  if (result.success) {
    console.info(styleText("green", `⚡ Done in ${duration}ms`));
  } else {
    console.info(styleText("red", `✘ Failed in ${duration}ms`));
    if (!NODE_ENV_IS_DEVELOPMENT) {
      process.exit(1);
    }
  }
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
 * Records the output files of a target, and deletes those written before, but not anymore, e.g.
 * after a route was renamed. Files which the other target writes, e.g. shared assets, are kept.
 * @param {Target} target
 * @param {import("bun").BuildArtifact[]} artifacts
 */
async function updateOutputs(target, artifacts) {
  const files = new Set(artifacts.map(({ path }) => path));
  const stale = target.outputs.difference(files);
  target.outputs = files;
  for (const file of stale) {
    if (!TARGETS.some(({ outputs }) => outputs.has(file))) {
      await rm(file, { force: true });
    }
  }
}

/**
 * Lists the largest outputs, like esbuild.
 * @param {import("bun").BuildArtifact[]} outputs
 */
function listOutputs(outputs) {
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
 * Bun.build has no watch mode, so rebuild the targets which read a changed file, and those with
 * unknown inputs. Files were added or deleted on "rename", e.g. new entry points, so all targets are
 * built then. A single save often fires several events, so they are debounced, and rebuilds never
 * run concurrently.
 */
function watchAndRebuild() {
  let changed = new Set();
  let renamed = false;
  let timer;
  let queue = Promise.resolve();

  const rebuild = async () => {
    const files = changed;
    const buildAll = renamed;
    changed = new Set();
    renamed = false;
    for (const target of TARGETS) {
      if (buildAll || !target.inputs?.isDisjointFrom(files)) {
        await build(target);
      }
    }
    watchOutsideFolders();
  };

  const onChange = (event, file) => {
    console.info(`Changed: ${file}`);
    changed.add(file);
    renamed ||= event === "rename";
    clearTimeout(timer);
    timer = setTimeout(() => (queue = queue.then(rebuild).catch(console.error)), 50);
  };

  // Input files outside of "src", e.g. shared modules. Also includes those of earlier builds, as
  // they are unknown after a failed build, e.g. to notice when a broken file is fixed.
  const outsideFiles = new Set();
  const watchedFolders = new Set();
  const isOutside = (file) =>
    !file.startsWith(`src${sep}`) && !file.split(sep).includes("node_modules");

  // Folders are watched instead of files, as many editors replace files when saving them.
  const watchOutsideFolders = () => {
    for (const file of TARGETS.flatMap(({ inputs = [] }) => [...inputs]).filter(isOutside)) {
      outsideFiles.add(file);
      const folder = dirname(file);
      if (watchedFolders.has(folder) || !existsSync(folder)) {
        continue;
      }
      watchedFolders.add(folder);
      const watcher = watch(folder, (event, filename) => {
        const changedFile = join(folder, filename ?? "");
        // Ignore unrelated files, e.g. "dist" in the project folder.
        if (outsideFiles.has(changedFile)) {
          onChange(event, changedFile);
        }
      });
      // E.g. the folder was deleted. It's watched again after the next build which reads its files.
      watcher.on("error", () => {
        watcher.close();
        watchedFolders.delete(folder);
      });
    }
  };

  watch("src", { recursive: true }, (event, filename) =>
    onChange(event, join("src", filename ?? "")),
  );
  watchOutsideFolders();
}

console.info(styleText("cyan", `Bundling with Bun v${Bun.version}`));

for (const target of TARGETS) {
  await build(target);
}
if (NODE_ENV_IS_DEVELOPMENT) {
  watchAndRebuild();
}
