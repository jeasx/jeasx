import * as esbuild from "esbuild";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { styleText } from "node:util";
import env from "./env.js";

env();

const CWD = process.cwd();
const CONFIG = (await import(pathToFileURL(join(CWD, "jeasx.config.js")).href)).default;
const NODE_ENV_IS_DEVELOPMENT = process.env.NODE_ENV === "development";

/** @type {import("esbuild").BuildOptions} */
const COMMON_OPTIONS = {
  minify: !NODE_ENV_IS_DEVELOPMENT,
  logLevel: "info",
  bundle: true,
  outdir: "dist",
  publicPath: "/",
  assetNames: "[dir]/[name]-[hash]",
  format: "esm",
};

/** @type {import("esbuild").BuildOptions} */
const SERVER_OPTIONS = {
  ...COMMON_OPTIONS,
  entryPoints: ["src/**/[*].*"],
  platform: "neutral",
  packages: "external",
  ...(await CONFIG.ESBUILD_SERVER_OPTIONS?.()),
};

/** @type {import("esbuild").BuildOptions} */
const BROWSER_OPTIONS = {
  ...COMMON_OPTIONS,
  entryPoints: ["src/**/index.*"],
  platform: "browser",
  packages: "bundle",
  ...(await CONFIG.ESBUILD_BROWSER_OPTIONS?.()),
};

console.info(styleText("cyan", `Bundling with esbuild v${esbuild.version}`));

for (const options of [SERVER_OPTIONS, BROWSER_OPTIONS]) {
  if (NODE_ENV_IS_DEVELOPMENT) {
    const context = await esbuild.context(options);
    // watch() starts the first build, but doesn't wait for it, so the server would start with an
    // empty "dist". rebuild() waits for this build instead of starting another one.
    // Build errors are already logged and fixed while watching, so don't stop on them.
    await context.watch();
    await context.rebuild().catch(() => {});
  } else {
    await esbuild.build(options);
  }
}
