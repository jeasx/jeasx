// Common patterns of Jeasx apps.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { cli, createProject, inject, removeProject } from "./support/helpers.js";

const FILES = {
  "jeasx.config.js": `import querystring from "node:querystring";
    export default {
      FASTIFY_SERVER: (fastify) => fastify
        .addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" },
          async (_request, body) => querystring.parse(body))
        // Leave multipart bodies unread, so routes can stream them.
        .addContentTypeParser("multipart/form-data", async () => {}),
    };`,
  "public/wizard/logo.txt": "logo",
  // Rate limit: a guard adds headers to every response and may answer itself.
  "src/limited/[...guard].js": `export default ({ request, reply }) => {
    reply.header("ratelimit-limit", "10");
    if (request.query.over) {
      return Response.json({ error: "Too many requests" }, { status: 429, headers: { "retry-after": "5" } });
    }
  };`,
  "src/limited/[quote].js": `export default () => ({ quote: "hi" });`,
  // Wizard: TypeScript guard which skips static files and redirects.
  "src/wizard/[...guard].ts": `export default function ({ request, reply }: any) {
    if (reply.file) {
      reply.header("x-static", "yes");
      return;
    }
    const step: string = request.path.slice("/wizard/".length);
    if (step === "done") return { booking: "B-1" };
    if (request.method === "POST" && request.body) return { submitted: request.body.name };
  }`,
  "src/wizard/[index].ts": `export default ({ reply }: any) => reply.redirect("/wizard/trip");`,
  "src/wizard/[trip].tsx": `export default ({ submitted }: { submitted?: string }) => <p>trip {submitted ?? "-"}</p>;`,
  "src/wizard/[done].tsx": `export default ({ booking }: { booking: string }) => <p>{booking}</p>;`,
  "src/wizard/[404].tsx": `export default () => <p>wizard 404</p>;`,
  // i18n: a guard puts helpers on this, the index redirects by header.
  "src/i18n/[...guard].js": `export default function ({ request }) {
    const locale = request.path.split("/")[2];
    if (locale === "de" || locale === "en") {
      this.lang = locale;
      this.t = (key) => ({ de: { hello: "Hallo" }, en: { hello: "Hello" } })[locale][key];
    }
  }`,
  "src/i18n/[index].js": `export default ({ request }) => new Response(null, {
    status: 302,
    headers: { location: "/i18n/" + (request.headers["accept-language"]?.startsWith("de") ? "de" : "en"), vary: "accept-language" },
  });`,
  "src/i18n/[...path].jsx": `export default function () {
    return this.lang ? <p lang={this.lang}>{this.t("hello")}</p> : null;
  }`,
  // Streaming: a guard overrides this.jsxToString for all routes below.
  "src/streaming/[...guard].js": `import { jsxToString } from "jsx-async-runtime";
    export default function () {
      this.jsxToString = (element) => typeof element === "string" ? element.toUpperCase() : jsxToString.call(this, element);
    }`,
  "src/streaming/[index].jsx": `export default () => <p>{"loud"}</p>;`,
  // A route which sets 404 itself doesn't fall through to [404].
  "src/[tile-worker].js": `export default ({ reply }) => { reply.status(404); return "Not found"; };`,
  "src/[404].js": `export default () => "root 404";`,
  // Proxy: pass a streamed body through a Response.
  "src/proxy/[index].js": `export default async () => {
    const upstream = new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode("up")); c.enqueue(new TextEncoder().encode("stream")); c.close(); },
    }), { status: 203, headers: { "content-type": "text/plain" } });
    return new Response(upstream.body, { status: upstream.status, headers: upstream.headers });
  };`,
  // POST redirect after a form submission.
  "src/form/[index].js": `export default ({ request, reply }) => request.method === "POST"
    ? reply.redirect("/form?name=" + request.body.name, 303)
    : "form " + (request.query.name ?? "");`,
  // Upload: stream a raw multipart body.
  "src/upload/[index].js": `export default async ({ request }) => {
    const data = await new Response(request.raw, { headers: { "content-type": request.headers["content-type"] } }).formData();
    return "uploaded " + data.get("file").name + " " + (await data.get("file").text());
  };`,
  // WebSocket-like routes take over the connection.
  "src/hijack/[index].js": `export default ({ reply }) => {
    reply.hijack();
    reply.raw.writeHead(299, { "content-type": "text/x-raw" });
    reply.raw.end("hijacked");
  };`,
};

for (const mode of ["production", "development"]) {
  describe(`app patterns (${mode})`, () => {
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
      assert.deepEqual(
        [ok.statusCode, ok.body, ok.headers["ratelimit-limit"]],
        [200, '{"quote":"hi"}', "10"],
      );
      const limited = get("/limited/quote?over=1");
      assert.deepEqual([limited.statusCode, limited.body], [429, '{"error":"Too many requests"}']);
      assert.deepEqual(
        [limited.headers["retry-after"], limited.headers["ratelimit-limit"]],
        ["5", "10"],
      );
      assert.match(limited.headers["content-type"], /^application\/json/);
    });

    test("TypeScript guards and routes, reply.file in guards, redirects and props", () => {
      const index = get("/wizard");
      assert.deepEqual([index.statusCode, index.headers.location], [302, "/wizard/trip"]);
      assert.equal(get("/wizard/trip").body, "<p>trip -</p>");
      const posted = get("/wizard/trip", {
        method: "POST",
        payload: "name=Ada",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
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
      assert.deepEqual(
        [de.statusCode, de.headers.location, de.headers.vary, de.body],
        [302, "/i18n/de", "accept-language", ""],
      );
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
      assert.deepEqual(
        [response.statusCode, response.body, response.headers["content-type"]],
        [203, "upstream", "text/plain"],
      );
    });

    test("post/redirect/get", () => {
      const posted = get("/form", {
        method: "POST",
        payload: "name=Bob",
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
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
      const response = get("/upload", {
        method: "POST",
        payload,
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      });
      assert.deepEqual([response.statusCode, response.body], [200, "uploaded a.txt file content"]);
    });

    test("routes can hijack the connection", () => {
      const response = get("/hijack", { raw: true });
      assert.deepEqual(
        [response.statusCode, response.headers["content-type"], response.body],
        [299, "text/x-raw", "hijacked"],
      );
    });
  });
}

// Patterns which configure Fastify: url rewriting, error handlers, hooks and caching.
const APP_FILES = {
  "jeasx.config.js": `export default {
    FASTIFY_SERVER_OPTIONS: () => ({
      // Cache busting ("/index~abc123.css") and clean urls ("/about.html").
      rewriteUrl: (req) => req.url.replace(/~[a-z0-9]*\\./, ".").replace(/\\.html(?=\\?|$)/, ""),
    }),
    FASTIFY_SEND_OPTIONS: () => ({ immutable: true, maxAge: "365d" }),
    FASTIFY_SERVER: (fastify) => fastify
      .setErrorHandler(async (error, request, reply) => {
        const status = error.statusCode >= 400 ? error.statusCode : 500;
        const message = status >= 500 ? "Internal server error" : error.message;
        if (String(request.headers.accept).includes("application/json")) {
          reply.status(status).type("application/json");
          return JSON.stringify({ error: message });
        }
        reply.status(status).type("text/plain; charset=utf-8");
        return message;
      })
      // Security headers for all responses, unless a route sets its own.
      .addHook("onSend", async (_request, reply) => {
        if (!reply.hasHeader("x-frame-options")) reply.header("x-frame-options", "DENY");
      }),
  };`,
  "public/index.css": "body{}",
  "src/[...guard].js": `export default function ({ request, reply }) {
    this.request = request;
    if (request.path === "/old") return reply.redirect("/new");
    if (request.path === "/guard-fail") {
      throw Object.assign(new Error("Guard says no"), { statusCode: 409 });
    }
    if (request.path.startsWith("/admin") && request.headers.authorization !== "Basic secret") {
      reply.header("www-authenticate", 'Basic realm="Restricted Area"');
      reply.status(401);
      return "Access denied!";
    }
  }`,
  "src/[404].jsx": `export default function () { return <h1>Not found: {this.request.path}</h1>; }`,
  "src/[new].js": `export default () => "new";`,
  "src/[about].js": `export default ({ request }) => "about " + request.url;`,
  "src/admin/[index].jsx": `export default () => <p>admin</p>;`,
  "src/favicon/[...path].js": `export default ({ request, reply }) => {
    if (!/^[a-z0-9-]+(\\.[a-z0-9-]+)+$/.test(request.path.slice("/favicon/".length))) {
      reply.status(404);
      return;
    }
    return new Response("icon", { headers: { "content-type": "image/x-icon" } });
  };`,
  "src/fail/[index].js": `export default ({ request }) => {
    const error = new Error(request.query.client ? "Invalid table" : "database is locked");
    if (request.query.client) error.statusCode = 422;
    throw error;
  };`,
  "src/api/[books.json].js": `export default ({ reply }) => {
    reply.header("access-control-allow-origin", "*");
    return [{ title: "Book" }];
  };`,
  "src/[download].js": `export default ({ reply }) => {
    reply.header("content-type", "application/pdf").header("x-frame-options", "SAMEORIGIN");
    return Buffer.from("%PDF-1.7");
  };`,
};

for (const mode of ["production", "development"]) {
  describe(`app patterns with Fastify configuration (${mode})`, () => {
    let dir;
    const env = mode === "development" ? { NODE_ENV: "development" } : {};
    const get = (url, extra = {}) => inject(dir, [{ url, ...extra }], env)[0];

    before(() => {
      dir = createProject(APP_FILES);
      const result = cli(dir, ["build"]);
      assert.equal(result.status, 0, result.stderr);
    });
    after(() => removeProject(dir));

    test("rewritten urls are used for static files and routes", () => {
      const css = get("/index~abc123.css");
      assert.deepEqual([css.statusCode, css.body], [200, "body{}"]);
      // request.url and request.path are the rewritten url.
      assert.equal(get("/about.html?x=1").body, "about /about?x=1");
    });

    test("send options set caching headers of static files", () => {
      assert.equal(
        get("/index.css").headers["cache-control"],
        "public, max-age=31536000, immutable",
      );
    });

    test("hooks apply to routes, static files, 404s and errors", () => {
      for (const url of ["/new", "/index.css", "/missing", "/fail"]) {
        assert.equal(get(url).headers["x-frame-options"], "DENY", url);
      }
      // Routes may set their own header.
      assert.equal(get("/download").headers["x-frame-options"], "SAMEORIGIN");
    });

    test("errors of routes are answered by a custom error handler", () => {
      const server = get("/fail");
      assert.deepEqual(
        [server.statusCode, server.body, server.headers["content-type"]],
        [500, "Internal server error", "text/plain; charset=utf-8"],
      );
      const client = get("/fail?client=1", { headers: { accept: "application/json" } });
      assert.deepEqual([client.statusCode, client.body], [422, '{"error":"Invalid table"}']);
      assert.match(client.headers["content-type"], /^application\/json/);
      // Errors of guards go to the error handler, too.
      const guard = get("/guard-fail");
      assert.deepEqual([guard.statusCode, guard.body], [409, "Guard says no"]);
    });

    test("basic auth guard answers with 401 and a string", () => {
      const denied = get("/admin");
      assert.deepEqual(
        [denied.statusCode, denied.body, denied.headers["www-authenticate"]],
        [401, "Access denied!", 'Basic realm="Restricted Area"'],
      );
      assert.equal(denied.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(
        get("/admin", { headers: { authorization: "Basic secret" } }).body,
        "<p>admin</p>",
      );
    });

    test("a guard can redirect", () => {
      const response = get("/old");
      assert.deepEqual([response.statusCode, response.headers.location], [302, "/new"]);
    });

    test("a [...path] route setting 404 without a response is answered by [404]", () => {
      const invalid = get("/favicon/not_a_domain");
      assert.deepEqual(
        [invalid.statusCode, invalid.body],
        [404, "<h1>Not found: /favicon/not_a_domain</h1>"],
      );
      const valid = get("/favicon/example.com");
      assert.deepEqual(
        [valid.statusCode, valid.body, valid.headers["content-type"]],
        [200, "icon", "image/x-icon"],
      );
    });

    test("routes named like files answer with JSON and binary data", () => {
      const books = get("/api/books.json");
      assert.deepEqual(
        [books.body, books.headers["access-control-allow-origin"]],
        ['[{"title":"Book"}]', "*"],
      );
      assert.match(books.headers["content-type"], /^application\/json/);
      const pdf = get("/download");
      assert.deepEqual([pdf.body, pdf.headers["content-type"]], ["%PDF-1.7", "application/pdf"]);
    });
  });
}
