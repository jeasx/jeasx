// Child process: loads serverless.js with CWD set to the built bench project,
// runs every scenario and prints the results as JSON on the last line.
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers";
import { SCENARIOS } from "./project.js";

const { duration, warmup, concurrency } = JSON.parse(process.argv[2]);
const { default: server } = await import("../serverless.js");
await server.ready();

/** @param {() => object} next */
async function measure(next, ms) {
  const latencies = [];
  const end = performance.now() + ms;
  async function lane() {
    while (performance.now() < end) {
      const request = next();
      const start = performance.now();
      const response = await server.inject(request.request);
      latencies.push(performance.now() - start);
      // Let the event loop turn like a real server would; otherwise work scheduled
      // with setImmediate (e.g. closing injected responses) piles up until out of memory.
      await new Promise(setImmediate);
      if (response.statusCode !== request.status) {
        throw new Error(
          `${request.request.url}: expected ${request.status}, got ${response.statusCode}`,
        );
      }
    }
  }
  const start = performance.now();
  await Promise.all(Array.from({ length: concurrency }, lane));
  const elapsed = performance.now() - start;
  latencies.sort((a, b) => a - b);
  const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))];
  return {
    requests: latencies.length,
    rps: (latencies.length / elapsed) * 1000,
    p50: pct(0.5),
    p99: pct(0.99),
  };
}

const MIXED = SCENARIOS.flatMap((s) => Array(s.weight).fill(s));
let i = 0;
const runs = [
  ...SCENARIOS.map((s) => [s.name, () => s]),
  ["mixed", () => MIXED[i++ % MIXED.length]],
];

const results = {};
for (const [name, next] of runs) {
  await measure(next, warmup);
  globalThis.gc?.();
  results[name] = await measure(next, duration);
}
await server.close();
console.log(JSON.stringify(results));
