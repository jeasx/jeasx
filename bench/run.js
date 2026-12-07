#!/usr/bin/env node
// Benchmark of the request handling in serverless.js (production mode).
//
//   node bench/run.js                   run and print results
//   node bench/run.js --save base.json  also store results, e.g. before a change
//   node bench/run.js --compare base.json  print the change against stored results
//
// Options: --runs 5 --duration 2000 --warmup 500 --concurrency 10
// Each run uses a fresh process; the median of all runs is reported.
// Requests are injected (no network), so the numbers reflect Jeasx + Fastify only.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { FILES } from "./project.js";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIR = join(ROOT, "bench", ".tmp");

const { values: args } = parseArgs({
  options: {
    runs: { type: "string", default: "5" },
    duration: { type: "string", default: "2000" },
    warmup: { type: "string", default: "500" },
    concurrency: { type: "string", default: "10" },
    save: { type: "string" },
    compare: { type: "string" },
  },
});

const env = { ...process.env, NODE_ENV: "production" };
for (const key of Object.keys(env)) if (key.startsWith("NODE_TEST")) delete env[key];

// Build the fixture project.
rmSync(DIR, { recursive: true, force: true });
const files = {
  "jeasx.config.js": "export default { FASTIFY_SERVER_OPTIONS: () => ({ logger: false }) };",
  "tsconfig.json": JSON.stringify({
    compilerOptions: { jsx: "react-jsx", jsxImportSource: "jsx-async-runtime" },
  }),
  ...FILES,
};
for (const [path, content] of Object.entries(files)) {
  mkdirSync(dirname(join(DIR, path)), { recursive: true });
  writeFileSync(join(DIR, path), content);
}
const build = spawnSync(process.execPath, [join(ROOT, "cli.js"), "build"], {
  cwd: DIR,
  env,
  encoding: "utf8",
});
if (build.status !== 0) throw new Error(`build failed:\n${build.stdout}\n${build.stderr}`);

// Bun reports a Node version in process.version, so it is asked directly.
const RUNTIME = globalThis.Bun
  ? `bun ${Bun.version} (${Bun.revision.slice(0, 7)})`
  : `${process.release.name} ${process.version}`;

const options = {
  duration: Number(args.duration),
  warmup: Number(args.warmup),
  concurrency: Number(args.concurrency),
};
console.log(
  `${RUNTIME}, ${args.runs} runs × ${options.duration}ms, concurrency ${options.concurrency}\n`,
);

/** @type {Array<Record<string, { rps: number, p50: number, p99: number }>>} */
const runs = [];
for (let r = 1; r <= Number(args.runs); r++) {
  process.stdout.write(`run ${r}/${args.runs}...\r`);
  const result = spawnSync(
    process.execPath,
    ["--expose-gc", join(ROOT, "bench", "worker.js"), JSON.stringify(options)],
    { cwd: DIR, env, encoding: "utf8" },
  );
  if (result.status !== 0) throw new Error(`run failed:\n${result.stdout}\n${result.stderr}`);
  runs.push(JSON.parse(result.stdout.trim().split("\n").pop()));
}
rmSync(DIR, { recursive: true, force: true });

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const results = {};
for (const name of Object.keys(runs[0])) {
  const all = runs.map((run) => run[name]);
  const rps = all.map((x) => x.rps);
  results[name] = {
    rps: median(rps),
    // Spread between runs, to judge if a difference is noise.
    spread: ((Math.max(...rps) - Math.min(...rps)) / median(rps)) * 100,
    p50: median(all.map((x) => x.p50)),
    p99: median(all.map((x) => x.p99)),
  };
}

const baseline = args.compare ? JSON.parse(readFileSync(args.compare, "utf8")).results : undefined;
const rows = {};
for (const [name, r] of Object.entries(results)) {
  const row = {
    "req/s": Math.round(r.rps).toLocaleString("en"),
    "±%": r.spread.toFixed(1),
    "p50 ms": r.p50.toFixed(3),
    "p99 ms": r.p99.toFixed(3),
  };
  if (baseline?.[name]) {
    const delta = ((r.rps - baseline[name].rps) / baseline[name].rps) * 100;
    row["vs base"] = `${delta >= 0 ? "+" : ""}${delta.toFixed(1)}%`;
  }
  rows[name] = row;
}
console.table(rows);

if (args.save) {
  writeFileSync(
    args.save,
    JSON.stringify({ runtime: RUNTIME, options, results }, null, 2),
  );
  console.log(`saved to ${args.save}`);
}
