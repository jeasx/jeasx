#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// "start" and "build": NODE_ENV defaults to "production" unless the environment sets it
// (e.g. "staging"). .env files never overwrite variables, so a NODE_ENV in a file is ignored.
// With "development" from a file, the build would watch forever, and the server would
// skip the manifest.

switch (process.argv[2]) {
  case "start":
    process.env.NODE_ENV ??= "production";
    await start();
    break;

  case "build":
    process.env.NODE_ENV ??= "production";
    await clean();
    await createDirectories();
    await bundle();
    await buildManifest();
    break;

  case "dev":
    process.env.NODE_ENV = "development";
    await clean();
    await createDirectories();
    await bundle();
    await start();
    break;

  case "clean":
    await clean();
    break;

  default:
    console.info(`💡 Usage: jeasx [dev|build|start|clean]`);
    process.exit(1);
}

async function start() {
  await import("./start.js");
}

async function clean() {
  await rm("dist", { recursive: true, force: true, maxRetries: 3 });
}

async function createDirectories() {
  await Promise.all([mkdir("src", { recursive: true }), mkdir("dist", { recursive: true })]);
}

async function buildManifest() {
  await import("./build-manifest.js");
}

async function bundle() {
  const bundler = process.env.JEASX_BUNDLER || (process.isBun ? "bun" : "esbuild");
  if (bundler !== "bun") {
    await import("./bundle-esbuild.js");
  } else if (process.isBun) {
    await import("./bundle-bun.js");
  } else {
    await spawnBunBundler();
  }
}

/**
 * Bun.build isn't available in Node, so run the bundler with Bun in a child process.
 * Resolves after the first build and exits if it fails. In development, the bundler
 * sends a message after the first build and keeps watching, otherwise it just exits.
 */
function spawnBunBundler() {
  const script = fileURLToPath(import.meta.resolve("./bundle-bun.js"));
  // Only env.js loads .env files, as Bun would use other rules, e.g. ".env.development" for builds.
  const child = spawn(findBun(), ["--no-env-file", script], {
    stdio: ["inherit", "inherit", "inherit", "ipc"],
  });

  return new Promise((resolve) => {
    let isWatching = false;

    child.once("message", () => {
      isWatching = true;
      resolve();
    });

    child.once("error", (error) => {
      console.error(
        error.code === "ENOENT" ? "Bun not found. Install it with: npm install bun" : error,
      );
      process.exit(1);
    });

    child.once("exit", (code, signal) => {
      if (!isWatching) {
        return code === 0 ? resolve() : process.exit(code ?? 1);
      }
      // The server keeps running without the bundler, so tell that changes aren't built anymore.
      // Ctrl+C and SIGTERM may stop both processes at once, which is no error.
      if (signal !== "SIGINT" && signal !== "SIGTERM") {
        console.error(`Bundler stopped (${signal ?? code}). Restart to build changes again.`);
      }
    });
  });
}

function findBun() {
  try {
    // The binary is named "bun.exe" on all platforms.
    return fileURLToPath(import.meta.resolve("bun/bin/bun.exe"));
  } catch {
    return "bun";
  }
}
