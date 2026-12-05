// Patterns used by the example routes of jeasx-expo.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { cli, createProject, inject, removeProject } from "./support/helpers.js";

const FILES = {
  "jeasx.config.js": /* js */ `import querystring from "node:querystring";
    export default {
      FASTIFY_SERVER: (fastify) => fastify
        .addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" },
          async (_request, body) => querystring.parse(body))
        // Leave multipart bodies unread, so routes can stream them.
        .addContentTypeParser("multipart/form-data", async () => {}),
    };`,
  "public/wizard/logo.txt": "logo",
  // Rate limit: a guard adds headers to every response and may answer itself.
  "src/limited/[...guard].js": /* js */ `export default ({ request, reply }) => {
    reply.header("ratelimit-limit", "10");
    if (request.query.over) {
      return Response.json({ error: "Too many requests" }, { status: 429, headers: { "retry-after": "5" } });
    }
  };`,
  "src/limited/[quote].js": /* js */ `export default () => ({ quote: "hi" });`,
  // Wizard: TypeScript guard which skips static files and redirects.
  "src/wizard/[...guard].ts": /* ts */ `export default function ({ request, reply }: any) {
    if (reply.file) {
      reply.header("x-static", "yes");
      return;
    }
    const step: string = request.path.slice("/wizard/".length);
    if (step === "done") return { booking: "B-1" };
    if (request.method === "POST" && request.body) return { submitted: request.body.name };
  }`,
  "src/wizard/[index].ts": /* ts */ `export default ({ reply }: any) => reply.redirect("/wizard/trip");`,
  "src/wizard/[trip].tsx": /* tsx */ `export default ({ submitted }: { submitted?: string }) => <p>trip {submitted ?? "-"}</p>;`,
  "src/wizard/[done].tsx": /* tsx */ `export default ({ booking }: { booking: string }) => <p>{booking}</p>;`,
  "src/wizard/[404].tsx": /* tsx */ `export default () => <p>wizard 404</p>;`,
  // i18n: a guard puts helpers on this, the index redirects by header.
  "src/i18n/[...guard].js": /* js */ `export default function ({ request }) {
    const locale = request.path.split("/")[2];
    if (locale === "de" || locale === "en") {
      this.lang = locale;
      this.t = (key) => ({ de: { hello: "Hallo" }, en: { hello: "Hello" } })[locale][key];
    }
  }`,
  "src/i18n/[index].js": /* js */ `export default ({ request }) => new Response(null, {
    status: 302,
    headers: { location: "/i18n/" + (request.headers["accept-language"]?.startsWith("de") ? "de" : "en"), vary: "accept-language" },
  });`,
  "src/i18n/[...path].jsx": /* jsx */ `export default function () {
    return this.lang ? <p lang={this.lang}>{this.t("hello")}</p> : null;
  }`,
  // Streaming: a guard overrides this.jsxToString for all routes below.
  "src/streaming/[...guard].js": /* js */ `import { jsxToString } from "jsx-async-runtime";
    export default function () {
      this.jsxToString = (element) => typeof element === "string" ? element.toUpperCase() : jsxToString.call(this, element);
    }`,
  "src/streaming/[index].jsx": /* jsx */ `export default () => <p>{"loud"}</p>;`,
  // A route which sets 404 itself doesn't fall through to [404].
  "src/[tile-worker].js": /* js */ `export default ({ reply }) => { reply.status(404); return "Not found"; };`,
  "src/[404].js": /* js */ `export default () => "root 404";`,
  // Proxy: pass a streamed body through a Response.
  "src/proxy/[index].js": /* js */ `export default async () => {
    const upstream = new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode("up")); c.enqueue(new TextEncoder().encode("stream")); c.close(); },
    }), { status: 203, headers: { "content-type": "text/plain" } });
    return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
  };`,
  // POST redirect after a form submission.
  "src/form/[index].js": /* js */ `export default ({ request, reply }) => request.method === "POST"
    ? reply.redirect("/form?name=" + request.body.name, 303)
    : "form " + (request.query.name ?? "");`,
  // Upload: stream a raw multipart body.
  "src/upload/[index].js": /* js */ `export default async ({ request }) => {
    const data = await new Response(request.raw, { headers: { "content-type": request.headers["content-type"] } }).formData();
    return "uploaded " + data.get("file").name + " " + (await data.get("file").text());
  };`,
  // WebSocket-like routes take over the connection.
  "src/hijack/[index].js": /* js */ `export default ({ reply }) => {
    reply.hijack();
    reply.raw.writeHead(299, { "content-type": "text/x-raw" });
    reply.raw.end("hijacked");
  };`,
};

for (const mode of ["production", "development"]) {
  describe(`jeasx-expo patterns (${mode})`, () => {
    let dir;
    const env = mode === "development" ? { NODE_ENV: "development" } : {};
    const get = (url, extra = {}) => inject(dir, [{ url, ...extra }], env)[0];

    before(() => {
      dir = createProject(FILES);
      const result = cli(dir, ["build"]);
      assert.equal(result.status, 0, result.stderr);
    });
    after(() => removeProject(dir));

    test("guards add headers to responses and can answer with Response.json", () => {
      const ok = get("/limited/quote");
      assert.deepEqual([ok.statusCode, ok.body, ok.headers["ratelimit-limit"]], [200, '{"quote":"hi"}', "10"]);
      const limited = get("/limited/quote?over=1");
      assert.deepEqual([limited.statusCode, limited.body], [429, '{"error":"Too many requests"}']);
      assert.deepEqual([limited.headers["retry-after"], limited.headers["ratelimit-limit"]], ["5", "10"]);
      assert.match(limited.headers["content-type"], /^application\/json/);
    });

    test("TypeScript guards and routes, reply.file in guards, redirects and props", () => {
      const index = get("/wizard");
      assert.deepEqual([index.statusCode, index.headers.location], [302, "/wizard/trip"]);
      assert.equal(get("/wizard/trip").body, "<p>trip -</p>");
      const posted = get("/wizard/trip", { method: "POST", payload: "name=Ada", headers: { "content-type": "application/x-www-form-urlencoded" } });
      assert.equal(posted.body, "<p>trip Ada</p>");
      assert.equal(get("/wizard/done").body, "<p>B-1</p>");
      const missing = get("/wizard/nope");
      assert.deepEqual([missing.statusCode, missing.body], [404, "<p>wizard 404</p>"]);
      // Guards run after the static file lookup, so they can see reply.file.
      const logo = get("/wizard/logo.txt");
      assert.deepEqual([logo.body, logo.headers["x-static"]], ["logo", "yes"]);
      assert.equal(get("/wizard/trip").headers["x-static"], undefined);
    });

    test("i18n: content negotiation and helpers on this", () => {
      const de = get("/i18n", { headers: { "accept-language": "de-DE,de;q=0.9" } });
      assert.deepEqual([de.statusCode, de.headers.location, de.headers.vary, de.body], [302, "/i18n/de", "accept-language", ""]);
      assert.equal(get("/i18n").headers.location, "/i18n/en");
      assert.equal(get("/i18n/de").body, '<p lang="de">Hallo</p>');
      assert.equal(get("/i18n/en/page").body, '<p lang="en">Hello</p>');
      assert.deepEqual([get("/i18n/fr").statusCode, get("/i18n/fr").body], [404, "root 404"]);
    });

    test("a guard can override this.jsxToString for all routes below", () => {
      assert.equal(get("/streaming").body, "<p>LOUD</p>");
    });

    test("a status set by a route is kept without falling through to [404]", () => {
      const response = get("/tile-worker");
      assert.deepEqual([response.statusCode, response.body], [404, "Not found"]);
    });

    test("a proxied Response body is streamed with status and headers", () => {
      const response = get("/proxy");
      assert.deepEqual([response.statusCode, response.body, response.headers["content-type"]], [203, "upstream", "text/plain"]);
    });

    test("post/redirect/get", () => {
      const posted = get("/form", { method: "POST", payload: "name=Bob", headers: { "content-type": "application/x-www-form-urlencoded" } });
      assert.deepEqual([posted.statusCode, posted.headers.location], [303, "/form?name=Bob"]);
      assert.equal(get("/form?name=Bob").body, "form Bob");
    });

    test("routes can stream raw request bodies", () => {
      const boundary = "----jeasx";
      const payload = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="a.txt"',
        "Content-Type: text/plain",
        "",
        "file content",
        `--${boundary}--`,
        "",
      ].join("\r\n");
      const response = get("/upload", { method: "POST", payload, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } });
      assert.deepEqual([response.statusCode, response.body], [200, "uploaded a.txt file content"]);
    });

    test("routes can hijack the connection", () => {
      const response = get("/hijack", { raw: true });
      assert.deepEqual([response.statusCode, response.headers["content-type"], response.body], [299, "text/x-raw", "hijacked"]);
    });
  });
}
