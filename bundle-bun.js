import { watch } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, normalize, relative } from "node:path";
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

/** @type {import("bun").BuildConfig} */
const SERVER_OPTIONS = {
  ...COMMON_OPTIONS,
  entrypoints: ["src/**/[[]*[]].*"],
  target: "node",
  packages: "external",
  ...(await CONFIG.BUN_SERVER_OPTIONS?.()),
};

/** @type {import("bun").BuildConfig} */
const BROWSER_OPTIONS = {
  ...COMMON_OPTIONS,
  entrypoints: ["src/**/index.*"],
  target: "browser",
  packages: "bundle",
  ...(await CONFIG.BUN_BROWSER_OPTIONS?.()),
};

/** Input files of each target's last successful build, so only affected targets are rebuilt. */
const INPUTS = new Map();

/** Output files of each target, so those not written anymore are deleted while watching. */
const OUTPUTS = new Map();

/**
 * Builds the server and the browser target.
 * @param {string[]} [changed] Changed files: only targets which read one of them, or whose inputs
 *   are unknown (e.g. after a failed build), are built. All targets are built if omitted.
 */
async function build(changed) {
  for (const options of [SERVER_OPTIONS, BROWSER_OPTIONS]) {
    const inputs = INPUTS.get(options);
    if (changed && inputs && !changed.some((file) => inputs.has(file))) {
      continue;
    }
    const start = performance.now();
    // Bun.build doesn't expand globs. Expand them on every build, so new files are picked up while watching.
    // Like esbuild, also match folders starting with a dot, e.g. "src/.well-known".
    const entrypoints = (
      await Promise.all(
        options.entrypoints.map((glob) => Array.fromAsync(new Bun.Glob(glob).scan({ dot: true }))),
      )
    ).flat();
    // Unlike esbuild, Bun.build fails without entry points (e.g. a project without "src/**/index.*").
    // Skip instead; while watching, entry points added later are picked up by the next build.
    if (entrypoints.length === 0) {
      continue;
    }
    // Like esbuild without "outbase", use the lowest common ancestor of the entry points as root,
    // so both bundlers write the same paths to "dist". Bun's own default differs and may nest
    // the output in "dist/src". A root set in jeasx.config.js takes precedence.
    const result = await Bun.build({
      root: lowestCommonAncestor(entrypoints.map(dirname)),
      ...options,
      entrypoints,
      // Lists the input files, also CSS files imported by "@import" and files referenced by url().
      metafile: NODE_ENV_IS_DEVELOPMENT,
    });
    if (result.success && NODE_ENV_IS_DEVELOPMENT) {
      // Normalized like the changed files, e.g. "\\" as separator on Windows.
      INPUTS.set(options, new Set(Object.keys(result.metafile.inputs).map(normalize)));
      await updateOutputs(options, new Set(result.outputs.map((output) => output.path)));
    } else {
      INPUTS.delete(options);
    }
    result.logs.forEach((log) => console.warn(log));

    if (result.success && !NODE_ENV_IS_DEVELOPMENT) {
      const outputs = result.outputs.toSorted((a, b) => b.size - a.size);
      console.info();
      for (const output of outputs.slice(0, MAX_LISTED_OUTPUTS)) {
        console.info(
          `  ${relative(CWD, output.path).padEnd(48)} ${styleText("cyan", `${(output.size / 1024).toFixed(1).padStart(10)}kb`)}`,
        );
      }
      if (outputs.length > MAX_LISTED_OUTPUTS) {
        console.info(`  ... and ${outputs.length - MAX_LISTED_OUTPUTS} more output files`);
      }
      console.info();
    }
    const duration = Math.round(performance.now() - start);
    console.info(
      result.success
        ? styleText("green", `⚡ Done in ${duration}ms`)
        : styleText("red", `✘ Failed in ${duration}ms`),
    );
    // Fail the production build only after the summary, so the failure is reported.
    if (!result.success && !NODE_ENV_IS_DEVELOPMENT) {
      process.exit(1);
    }
  }
}

/**
 * Records the output files of a target, and deletes those it wrote before, but not anymore, e.g.
 * after a route was renamed. Files which the other target writes, e.g. shared assets, are kept.
 * @param {import("bun").BuildConfig} options
 * @param {Set<string>} files
 */
async function updateOutputs(options, files) {
  const stale = [...(OUTPUTS.get(options) ?? [])].filter((file) => !files.has(file));
  OUTPUTS.set(options, files);
  if (stale.length > 0) {
    const current = new Set([...OUTPUTS.values()].flatMap((outputs) => [...outputs]));
    await Promise.all(
      stale.filter((file) => !current.has(file)).map((file) => rm(file, { force: true })),
    );
  }
}

/**
 * Returns the lowest common ancestor of the directories, e.g. "src" for ["src/a", "src/b/c"].
 * @param {string[]} dirs
 */
function lowestCommonAncestor(dirs) {
  return dirs.reduce((ancestor, dir) => {
    while (relative(ancestor, dir).startsWith("..")) ancestor = dirname(ancestor);
    return ancestor;
  });
}

console.info(styleText("cyan", `Bundling with Bun v${Bun.version}`));

await build();

if (NODE_ENV_IS_DEVELOPMENT) {
  // Bun.build has no watch mode, so rebuild on changes. Build errors are logged, so don't stop on them.
  // A single save often fires several events, so debounce them, and never rebuild concurrently.
  // Files were added or deleted on "rename", e.g. new entry points, so all targets are built then.
  let changed = new Set();
  let renamed = false;
  let timer;
  let queue = Promise.resolve();
  const rebuild = () => {
    const files = renamed ? undefined : [...changed];
    changed = new Set();
    renamed = false;
    return build(files);
  };
  watch("src", { recursive: true }, (event, filename) => {
    const file = join("src", filename ?? "");
    console.info(`Changed: ${file}`);
    changed.add(normalize(file));
    renamed ||= event === "rename";
    clearTimeout(timer);
    timer = setTimeout(() => (queue = queue.then(rebuild).catch(console.error)), 50);
  });
}
