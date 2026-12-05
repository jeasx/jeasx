// Child process: loads serverless.js with CWD set to a test project and injects requests.
import { utimesSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";

const steps = JSON.parse(process.argv[2]);
const { default: server } = await import("../../serverless.js");
const responses = [];
for (const step of steps) {
  if (step.write) {
    for (const [path, content] of Object.entries(step.write)) {
      writeFileSync(join(process.cwd(), path), content);
      // Ensure a different mtime, even on file systems with coarse resolution.
      const time = new Date(Date.now() + 10_000 * (responses.length + 1));
      utimesSync(join(process.cwd(), path), time, time);
    }
    continue;
  }
  if (step.raw) {
    // Real HTTP request, as inject() normalizes dot segments in urls.
    responses.push(await rawRequest(step.url));
    continue;
  }
  const response = await server.inject(step);
  responses.push({ statusCode: response.statusCode, headers: response.headers, body: response.body });
}
await server.close();

async function rawRequest(path) {
  if (!server.server.listening) await server.listen({ host: "127.0.0.1", port: 0 });
  const { port } = server.server.address();
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port, path }, (res) => {
      let body = "";
      // Settle on "close": an aborted response never emits "end".
      res
        .setEncoding("utf8")
        .on("data", (c) => (body += c))
        .on("error", () => {})
        .on("close", () =>
          resolve({ statusCode: res.statusCode, headers: res.headers, body, complete: res.complete }),
        );
    }).on("error", reject).end();
  });
}
console.log(JSON.stringify(responses));
