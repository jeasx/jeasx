import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { cli, createProject, inject, removeProject } from "./support/helpers.js";

// Sends a stream without returning the reply: the response is still pending when the route returns.
const SEND_STREAM = `import { Readable } from "node:stream";
  export default ({ reply }) => {
    reply.type("text/plain").send(Readable.from((async function* () {
      yield "a";
      await new Promise((r) => setTimeout(r, 5));
      yield "b";
    })()));
  };`;

const FILES = {
  "jeasx.config.js": `export default {
    FASTIFY_SERVER_OPTIONS: () => ({ trustProxy: true }),
    FASTIFY_SERVER: async (fastify) => fastify.get("/custom-route", async () => "custom"),
  };`,
  "src/[index].js": `export default () => "home";`,
  "src/[...guard].js": `export default function ({ request, reply }) {
    if (request.path === "/forbidden") return reply.code(403).send("forbidden");
    this.root = "root-context";
    return { user: "alice" };
  }`,
  "src/[page].js": `export default ({ request }) => "page " + request.route + " " + request.path;`,
  "src/[404].js": `export default ({ request }) => "root 404 " + request.route;`,
  "src/about/[index].js": `export default ({ user }) => "about " + user;`,
  "src/blog/[...path].js": `export default ({ request }) => "blog " + request.path + " " + request.route;`,
  "src/sub/[404].js": `export default () => "sub 404";`,
  "src/sub/[...path].js": `export default () => null;`,
  "src/teapot/[404].js": `export default ({ reply }) => { reply.status(418); return "teapot"; };`,
  "src/null404/[404].js": `export default () => null;`,
  "src/ctx/[...guard].js": `export default function () { this.value = "guard-set"; }`,
  "src/ctx/[index].js": `export default function () { return this.root + " " + this.value; }`,
  "src/props/[...guard].js": `export default () => ({ user: "bob", extra: 1 });`,
  "src/props/[index].js": `export default ({ user, extra }) => user + extra;`,
  // Nested guards add props from root to edge; deeper guards override earlier props.
  "src/nested/[...guard].js": `export default ({ user }) => ({ level1: user, shared: "level1" });`,
  "src/nested/a/[...guard].js": `export default ({ level1 }) => ({ level2: level1 + "+2", shared: "level2" });`,
  "src/nested/a/b/[...guard].js": `export default () => undefined;`,
  "src/nested/a/b/c/[...guard].js": `export default ({ level2 }) => ({ level4: level2 + "+4" });`,
  "src/nested/a/b/c/[index].js": `export default ({ user, level1, level2, level4, shared }) => ({ user, level1, level2, level4, shared });`,
  "src/nested/a/[...path].js": `export default ({ level1, level2, level4, shared }) => ({ level1, level2, level4: level4 ?? null, shared });`,
  "src/onlyguard/[...guard].js": `export default () => ({ secret: "never" });`,
  "src/arrayguard/[...guard].js": `export default () => [1, 2];`,
  "src/arrayguard/[index].js": `export default () => "unreachable";`,
  "src/json/[index].js": `export default () => ({ a: 1 });`,
  "src/array/[index].js": `export default () => [1, 2];`,
  "src/number/[index].js": `export default () => 42;`,
  "src/default/[index].js": `export default "plain default";`,
  "src/nodefault/[index].js": `export const x = 1;`,
  "src/readable/[index].js": `import { Readable } from "node:stream";
    export default () => Readable.from(["a", "b"]);`,
  "src/webstream/[index].js": `export default () => new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode("web")); c.close(); } });`,
  "src/bytes/[index].js": `export default () => new TextEncoder().encode("bytes");`,
  "src/response/[index].js": `export default () => new Response("resp", { status: 201, headers: { "content-type": "text/plain" } });`,
  "src/typed/[index].js": `export default ({ reply }) => { reply.type("text/plain"); return "typed"; };`,
  "src/sent/[index].js": `export default ({ reply }) => { reply.send("sent directly"); };`,
  "src/sent-stream/[index].js": SEND_STREAM,
  "src/throws/[index].js": `export default () => { throw new Error("boom"); };`,
  "src/async/[index].js": `export default async () => { await new Promise((r) => setTimeout(r, 5)); return "async"; };`,
  "src/handler/[index].js": `export default function () {
    this.responseHandler = async function (payload) { return payload.toUpperCase() + this.root; };
    return "handled";
  }`,
  "src/jsx/[index].jsx": `export default function ({ user }) {
    return <p class="x">Hello {user}</p>;
  }`,
  "src/ip/[index].js": `export default ({ request }) => request.ip;`,
  "src/[health].json": `{ "status": "ok" }`,
  "src/csrf/[...guard].js": `export default ({ request }) => request.method === "POST"
    ? new Response("cross site", { status: 403, headers: { "content-type": "text/plain" } })
    : undefined;`,
  "src/csrf/[index].js": `export default () => "csrf ok";`,
  "src/redirect/[index].js": `export default () => new Response(null, { status: 303, headers: { location: "/about" } });`,
  "src/reply-redirect/[index].js": `export default ({ reply }) => reply.redirect("/about", 301);`,
  "src/[export.csv].js": `export default () => new Response("a,b\\n1,2", { headers: {
    "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="x.csv"' } });`,
  "src/echo/[index].js": `export default ({ request }) => ({ body: request.body, query: request.query });`,
  "src/counter/[index].js": `export default function () {
    this.count = (this.count ?? 0) + 1;
    return String(this.count);
  }`,
  "src/falsy/[empty].js": `export default () => "";`,
  "src/falsy/[false].js": `export default () => false;`,
  "src/falsy/[zero].js": `export default () => 0;`,
  "src/segments/[...path].js": `export default ({ request }) => request.path + " " + request.url;`,
  "src/[hello world].js": `export default () => "spaced route";`,
  "src/[über].js": `export default () => "unicode route";`,
  "src/[v1.2].js": `export default () => "dotted route";`,
  "src/slow/[index].js": `export default async function ({ request }) {
    this.id = request.query.id;
    await new Promise((r) => setTimeout(r, Number(request.query.ms)));
    return this.id + ":" + request.query.id;
  }`,
  "src/guard-throws/[...guard].js": `export default async () => { throw new Error("guard failed"); };`,
  "src/guard-throws/[index].js": `export default () => "unreachable";`,
  "src/handler-throws/[index].js": `export default function () {
    this.responseHandler = () => { throw new Error("handler failed"); };
    return "never sent";
  }`,
  "src/handler-404/[...guard].js": `export default function ({ reply }) {
    this.responseHandler = (payload) => "handled " + reply.statusCode + " " + payload;
  }`,
  "src/jsx-head/[index].jsx": `export default () => <p>head</p>;`,
  "src/arraybuffer/[index].js": `export default () => new TextEncoder().encode("ab").buffer;`,
  "src/blob/[index].js": `export default () => new Blob(["blob"]);`,
  // Order of named, index and dynamic routes in the same folder.
  "src/order/[a].js": `export default () => "named a";`,
  "src/order/a/[index].js": `export default () => "index a";`,
  "src/order/b/[index].js": `export default () => "index b";`,
  "src/order/[c].js": `export default () => undefined;`,
  "src/order/[...path].js": `export default ({ request }) => "dynamic " + request.path;`,
  // Modules without brackets are no endpoints.
  "src/order/helper.js": `export default () => "helper";`,
  "src/[uses-helper].js": `import helper from "./order/helper.js"; export default helper;`,
  "src/api/[posts.json].js": `export default ({ request, reply }) => {
    if (request.method === "POST") {
      reply.status(201);
      return { created: request.body.title };
    }
    return { tags: request.query.tag };
  };`,
  "src/this-props/[...guard].js": `export default function () { return { this: this }; }`,
  "src/this-props/[index].js": `export default function (props) { return String(props.this === this); }`,
  // Each route bundles its own copy of a module; globalThis is shared.
  "src/counter-lib.js": `let count = 0;
    export const next = () => ++count;
    export const nextShared = () => (globalThis.sharedCount = (globalThis.sharedCount ?? 0) + 1);`,
  "src/copies/[a].js": `import { next, nextShared } from "../counter-lib.js"; export default () => next() + " " + nextShared();`,
  "src/copies/[b].js": `import { next, nextShared } from "../counter-lib.js"; export default () => next() + " " + nextShared();`,
  "src/method/[index].js": `export default ({ request }) => request.method;`,
};

for (const mode of ["production", "development"]) {
  describe(`routing (${mode})`, () => {
    let dir;
    const env = mode === "development" ? { NODE_ENV: "development" } : {};
    const get = (url, extra = {}) => inject(dir, [{ url, ...extra }], env)[0];
    const getAll = (steps) => inject(dir, steps, env);

    before(() => {
      dir = createProject(FILES);
      const result = cli(dir, ["build"]);
      assert.equal(result.status, 0, result.stderr);
    });
    after(() => removeProject(dir));

    test("index, named routes, guards, paths and 404s", () => {
      const r = getAll([
        { url: "/" },
        { url: "/about" },
        { url: "/about/" },
        { url: "/page" },
        { url: "/blog" },
        { url: "/blog/a/b" },
        { url: "/missing" },
        { url: "/sub/x" },
        { url: "/sub/404" },
        { url: "/404" },
        { url: "/teapot/x" },
        { url: "/null404/x" },
        { url: "/forbidden" },
        { url: "/about?x=1&y=/z" },
        { url: "//about" },
        { url: "/%5Cabout" },
        { url: "/ab%6Fut" },
        { url: "/sub/404/" },
        { url: "/about/404" },
      ]);
      const pick = (i) => [r[i].statusCode, r[i].body];
      assert.deepEqual(pick(0), [200, "home"]);
      assert.equal(r[0].headers["content-type"], "text/html; charset=utf-8");
      assert.deepEqual(pick(1), [200, "about alice"]);
      assert.deepEqual(pick(2), [200, "about alice"]);
      assert.deepEqual(pick(3), [200, "page /[page] /page"]);
      assert.deepEqual(pick(4), [200, "blog /blog /blog/[...path]"]);
      assert.deepEqual(pick(5), [200, "blog /blog/a/b /blog/[...path]"]);
      assert.deepEqual(pick(6), [404, "root 404 /[404]"]);
      // [...path] returning null falls through to [404].
      assert.deepEqual(pick(7), [404, "sub 404"]);
      // Requesting a 404 page directly preserves status 200.
      assert.deepEqual(pick(8), [200, "sub 404"]);
      assert.deepEqual(pick(9), [200, "root 404 /[404]"]);
      // A status set by [404] is preserved.
      assert.deepEqual(pick(10), [418, "teapot"]);
      // A [404] returning null stops processing with an empty 404.
      assert.deepEqual(pick(11), [404, ""]);
      assert.deepEqual(pick(12), [403, "forbidden"]);
      assert.deepEqual(pick(13), [200, "about alice"]);
      assert.deepEqual(pick(14), [200, "about alice"]);
      assert.deepEqual(pick(15), [200, "about alice"]);
      assert.deepEqual(pick(16), [200, "about alice"]);
      assert.deepEqual(pick(17), [200, "sub 404"]);
      // Only the [404] of the requested directory keeps status 200.
      assert.deepEqual(pick(18), [404, "root 404 /[404]"]);
    });

    test("falsy responses are sent, only null and undefined fall through", () => {
      const [empty, falsy, zero] = getAll([
        { url: "/falsy/empty" },
        { url: "/falsy/false" },
        { url: "/falsy/zero" },
      ]);
      assert.deepEqual(
        [empty.statusCode, empty.body, empty.headers["content-type"]],
        [200, "", "text/html; charset=utf-8"],
      );
      assert.deepEqual([falsy.statusCode, falsy.body], [200, "false"]);
      assert.deepEqual([zero.statusCode, zero.body], [200, "0"]);
    });

    test("encoded slashes are path separators, request.url keeps the raw form", () => {
      // Routes are files, whose names can't contain a slash, so a segment can't either.
      const [slash, plus] = getAll([{ url: "/segments/a%2Fb" }, { url: "/segments/a+b" }]);
      assert.equal(slash.body, "/segments/a/b /segments/a%2Fb");
      assert.equal(plus.body, "/segments/a+b /segments/a+b");
    });

    test("route names may contain spaces, unicode and dots", () => {
      const r = getAll([{ url: "/hello%20world" }, { url: "/%C3%BCber" }, { url: "/v1.2" }]);
      assert.deepEqual(
        r.map((response) => [response.statusCode, response.body]),
        [
          [200, "spaced route"],
          [200, "unicode route"],
          [200, "dotted route"],
        ],
      );
    });

    test("this and props never leak between concurrent requests", () => {
      const r = getAll([
        {
          parallel: [
            { url: "/slow?id=a&ms=40" },
            { url: "/slow?id=b&ms=1" },
            { url: "/slow?id=c&ms=20" },
          ],
        },
      ]);
      assert.deepEqual(
        r.map((response) => response.body),
        ["a:a", "b:b", "c:c"],
      );
    });

    test("errors of guards and response handlers answer with 500", () => {
      assert.equal(get("/guard-throws").statusCode, 500);
      const handler = get("/handler-throws");
      assert.equal(handler.statusCode, 500);
      assert.doesNotMatch(handler.body, /never sent/);
    });

    test("response handlers also receive [404] pages", () => {
      const response = get("/handler-404/x");
      assert.deepEqual([response.statusCode, response.body], [404, "handled 404 root 404 /[404]"]);
    });

    test("HEAD requests to JSX and stream routes send headers without body", () => {
      for (const url of ["/jsx-head", "/readable", "/webstream"]) {
        const response = get(url, { method: "HEAD" });
        assert.deepEqual([response.statusCode, response.body], [200, ""], url);
        assert.equal(response.headers["content-type"], "text/html; charset=utf-8", url);
      }
    });

    test("named routes win over index and dynamic routes, unless they return nothing", () => {
      const r = getAll(["/order/a", "/order/b", "/order/c", "/order/x/y"].map((url) => ({ url })));
      assert.deepEqual(
        r.map((response) => response.body),
        ["named a", "index b", "dynamic /order/c", "dynamic /order/x/y"],
      );
    });

    test("modules without brackets are no endpoints", () => {
      const [helper, compiled, used] = getAll([
        { url: "/order/helper" },
        { url: "/order/helper.js" },
        { url: "/uses-helper" },
      ]);
      assert.equal(helper.body, "dynamic /order/helper");
      assert.equal(compiled.body, "dynamic /order/helper.js");
      assert.equal(used.body, "helper");
    });

    test("JSON APIs: status for objects and repeated query parameters", () => {
      const [created, list] = getAll([
        { url: "/api/posts.json", method: "POST", payload: { title: "Hello" } },
        { url: "/api/posts.json?tag=a&tag=b" },
      ]);
      assert.deepEqual([created.statusCode, created.body], [201, '{"created":"Hello"}']);
      assert.equal(list.body, '{"tags":["a","b"]}');
    });

    test("a guard can pass this as props (e.g. for MDX)", () => {
      assert.equal(get("/this-props").body, "true");
    });

    test("each route has its own copy of a module, globalThis is shared", () => {
      const r = getAll([{ url: "/copies/a" }, { url: "/copies/b" }, { url: "/copies/a" }]);
      const [local, shared] = [0, 1].map((i) => r.map((response) => response.body.split(" ")[i]));
      assert.deepEqual(shared, ["1", "2", "3"]);
      // On Bun, development mode imports route modules again for every request
      // (Bun ignores the query of import urls), so module state starts over.
      if (mode === "production" || !process.versions.bun) {
        assert.deepEqual(local, ["1", "1", "2"]);
      }
    });

    test("special segments are not reachable by name", () => {
      const r = getAll([
        { url: "/index" },
        { url: "/INDEX" },
        { url: "/...guard" },
        { url: "/...path" },
        { url: "/[index]" },
        { url: "/constructor" },
        { url: "/__proto__" },
      ]);
      for (const response of r) {
        assert.equal(response.statusCode, 404);
        assert.equal(response.body, "root 404 /[404]");
      }
    });

    test("malformed paths are rejected with 400", () => {
      for (const url of [
        "/%E0%A4%A",
        "/a/../b",
        "/..",
        "/a/./b",
        "/.",
        "/a/%2E%2E/b",
        "/a/%2e/b",
        "/%2e",
        "/%2e%2e/x",
        "/a%2F..%2Fb",
        "/a%00b",
        "/a%5C..%5Cb",
      ]) {
        const response = get(url, { raw: true });
        assert.equal(response.statusCode, 400, url);
        // Fastify rejects some malformed urls itself; all others come with an empty body.
        if (url !== "/%E0%A4%A") assert.equal(response.body, "", url);
      }
      // Paths must start with a slash.
      assert.equal(get("*", { raw: true, method: "OPTIONS" }).statusCode, 400);
      // Dots inside segments are fine.
      assert.equal(get("/..a").statusCode, 404);
    });

    test("fragments are dropped like the query string", () => {
      // Browsers never send them, but other clients may, also with malformed encodings,
      // which Fastify doesn't check after "#".
      const urls = ["/blog/a#b", "/blog/a#%zz", "/blog/a#%", "/blog/a#x?y=%"];
      // Fastify rejects urls in absolute form with a fragment itself.
      const absolute = "http://evil.example/blog/a#b";
      const r = getAll([...urls, absolute].map((url) => ({ url, raw: true })));
      urls.forEach((url, i) => {
        assert.deepEqual([r[i].statusCode, r[i].body], [200, "blog /blog/a /blog/[...path]"], url);
      });
      assert.equal(r[urls.length].statusCode, 400, absolute);
    });

    test("paths too long for the file system fall through to [404]", () => {
      // Names longer than 255 bytes, and paths longer than PATH_MAX (4096 on Linux),
      // can't name a route module, so they are answered like any other missing route.
      for (const url of ["/" + "a".repeat(300), "/ab".repeat(1500)]) {
        const response = get(url);
        assert.deepEqual(
          [response.statusCode, response.body],
          [404, "root 404 /[404]"],
          `${url.length} chars`,
        );
      }
    });

    test("each request gets its own this context", () => {
      assert.deepEqual(
        getAll([{ url: "/counter" }, { url: "/counter" }]).map((r) => r.body),
        ["1", "1"],
      );
    });

    test("nested guards add props for all routes below them", () => {
      assert.equal(
        get("/nested/a/b/c").body,
        '{"user":"alice","level1":"alice","level2":"alice+2","level4":"alice+2+4","shared":"level2"}',
      );
      // Guards below the requested path don't run.
      assert.equal(
        get("/nested/a/x").body,
        '{"level1":"alice","level2":"alice+2","level4":null,"shared":"level2"}',
      );
    });

    test("urls in absolute form are routed by their path", () => {
      // Servers must accept them (RFC 9112), but the host is ignored.
      const r = getAll([
        { url: "http://evil.example/about?x=1", raw: true },
        { url: "https://evil.example", raw: true },
        { url: "http://evil.example//page", raw: true },
        { url: "http://evil.example/a/%2E%2E/b", raw: true },
      ]);
      assert.deepEqual([r[0].statusCode, r[0].body], [200, "about alice"]);
      assert.deepEqual([r[1].statusCode, r[1].body], [200, "home"]);
      assert.deepEqual([r[2].statusCode, r[2].body], [200, "page /[page] /page"]);
      assert.equal(r[3].statusCode, 400);
    });

    test("context and props", () => {
      assert.equal(get("/ctx").body, "root-context guard-set");
      assert.equal(get("/props").body, "bob1");
      // Props from guards are never sent as response.
      assert.deepEqual(
        [get("/onlyguard").statusCode, get("/onlyguard").body],
        [404, "root 404 /[404]"],
      );
      // Only plain objects are props; other values are responses.
      const arr = get("/arrayguard");
      assert.deepEqual([arr.statusCode, arr.body], [200, "[1,2]"]);
    });

    test("response types", () => {
      const r = getAll(
        [
          "/json",
          "/array",
          "/number",
          "/default",
          "/nodefault",
          "/readable",
          "/webstream",
          "/bytes",
          "/response",
          "/typed",
          "/sent",
          "/throws",
          "/async",
        ].map((url) => ({ url })),
      );
      const [
        json,
        array,
        number,
        def,
        nodefault,
        readable,
        web,
        bytes,
        resp,
        typed,
        sent,
        throws,
        asy,
      ] = r;
      assert.equal(json.body, '{"a":1}');
      assert.match(json.headers["content-type"], /^application\/json/);
      assert.equal(array.body, "[1,2]");
      assert.equal(number.body, "42");
      assert.deepEqual([def.statusCode, def.body], [200, "plain default"]);
      assert.equal(def.headers["content-type"], "text/html; charset=utf-8");
      // A module without default export doesn't answer.
      assert.deepEqual([nodefault.statusCode, nodefault.body], [404, "root 404 /[404]"]);
      for (const [response, body] of [
        [readable, "ab"],
        [web, "web"],
        [bytes, "bytes"],
      ]) {
        assert.equal(response.body, body);
        assert.equal(response.headers["content-type"], "text/html; charset=utf-8");
      }
      assert.deepEqual(
        [resp.statusCode, resp.body, resp.headers["content-type"]],
        [201, "resp", "text/plain"],
      );
      assert.deepEqual([typed.body, typed.headers["content-type"]], ["typed", "text/plain"]);
      assert.deepEqual([sent.statusCode, sent.body], [200, "sent directly"]);
      assert.equal(throws.statusCode, 500);
      assert.equal(asy.body, "async");
    });

    test("a stream sent without returning the reply isn't answered by later routes", () => {
      // The stream is still being sent when the route returns: the root [404] must not answer.
      const response = get("/sent-stream");
      assert.deepEqual(
        [response.statusCode, response.body, response.headers["content-type"]],
        [200, "ab", "text/plain"],
      );
    });

    test("other binary types are serialized by Fastify", () => {
      // Like in plain Fastify: only Uint8Array (and Buffer) are sent as bytes.
      for (const url of ["/arraybuffer", "/blob"]) {
        const response = get(url);
        assert.deepEqual([response.statusCode, response.body], [200, "{}"], url);
        assert.match(response.headers["content-type"], /^application\/json/, url);
      }
    });

    test("response handler and jsx", () => {
      assert.equal(get("/handler").body, "HANDLEDroot-context");
      const jsx = get("/jsx");
      assert.equal(jsx.body, '<p class="x">Hello alice</p>');
      assert.equal(jsx.headers["content-type"], "text/html; charset=utf-8");
    });

    test("all methods are routed", () => {
      for (const method of ["GET", "POST", "PUT", "DELETE", "PATCH"]) {
        assert.equal(get("/method", { method }).body, method);
      }
      const head = get("/method", { method: "HEAD" });
      assert.deepEqual([head.statusCode, head.body], [200, ""]);
    });

    test("common response patterns", () => {
      const health = get("/health");
      assert.deepEqual([health.statusCode, health.body], [200, '{"status":"ok"}']);
      assert.match(health.headers["content-type"], /^application\/json/);
      // A guard answering with a Response stops all further routes.
      const denied = get("/csrf", { method: "POST" });
      assert.deepEqual(
        [denied.statusCode, denied.body, denied.headers["content-type"]],
        [403, "cross site", "text/plain"],
      );
      assert.equal(get("/csrf").body, "csrf ok");
      const redirect = get("/redirect");
      assert.deepEqual(
        [redirect.statusCode, redirect.headers.location, redirect.body],
        [303, "/about", ""],
      );
      const replyRedirect = get("/reply-redirect");
      assert.deepEqual([replyRedirect.statusCode, replyRedirect.headers.location], [301, "/about"]);
      const csv = get("/export.csv");
      assert.deepEqual(
        [csv.body, csv.headers["content-type"]],
        ["a,b\n1,2", "text/csv; charset=utf-8"],
      );
      assert.equal(csv.headers["content-disposition"], 'attachment; filename="x.csv"');
      const echo = get("/echo?q=1", { method: "POST", payload: { a: [1] } });
      assert.equal(echo.body, '{"body":{"a":[1]},"query":{"q":"1"}}');
    });

    test("config: FASTIFY_SERVER_OPTIONS and FASTIFY_SERVER", () => {
      assert.equal(get("/ip", { headers: { "x-forwarded-for": "1.2.3.4" } }).body, "1.2.3.4");
      assert.equal(get("/custom-route").body, "custom");
    });
  });
}

describe("routing without any route", () => {
  test("answers with an empty 404", () => {
    const dir = createProject({
      "src/a/[index].js": `export default () => null;`,
      // Props of guards must never be sent, even if no route answers at all.
      "src/[...guard].js": `export default () => ({ secret: "props" });`,
      "src/handled/[...guard].js": `export default function ({ reply }) {
        this.responseHandler = (payload) => "handled " + reply.statusCode + " " + payload;
      }`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      for (const env of [{}, { NODE_ENV: "development" }]) {
        const [missing, nulled] = inject(dir, [{ url: "/x" }, { url: "/a" }], env);
        assert.deepEqual([missing.statusCode, missing.body], [404, ""]);
        assert.deepEqual([nulled.statusCode, nulled.body], [404, ""]);
        // Response handlers receive undefined if no route answers.
        const [handled] = inject(dir, [{ url: "/handled/x" }], env);
        assert.deepEqual([handled.statusCode, handled.body], [404, "handled 404 undefined"]);
      }
    } finally {
      removeProject(dir);
    }
  });
});

describe("paths deeper than all routes", () => {
  test("are answered by the closest routes above them", () => {
    const dir = createProject({
      "src/[404].js": `export default () => "root 404";`,
      "src/a/b/[...guard].js": `export default () => ({ guard: "a/b" });`,
      "src/a/b/[...path].js": `export default ({ request, guard }) => request.path + " " + guard;`,
      "src/x/[...guard].js": `export default ({ reply }) => reply.code(401).send("denied");`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      for (const env of [{}, { NODE_ENV: "development" }]) {
        const urls = ["/a/b", "/a/b/c", "/a/b/c/d/e/f", "/a/c/d/e/f", "/x", "/x/a/b/c/d"];
        const responses = inject(
          dir,
          urls.map((url) => ({ url })),
          env,
        );
        assert.deepEqual(
          responses.map((r) => [r.statusCode, r.body]),
          [
            [200, "/a/b a/b"],
            [200, "/a/b/c a/b"],
            [200, "/a/b/c/d/e/f a/b"],
            [404, "root 404"],
            [401, "denied"],
            [401, "denied"],
          ],
        );
      }
    } finally {
      removeProject(dir);
    }
  });

  test("don't block the production server", () => {
    const dir = createProject({
      // The first and the last route of a request, so all lookups happen in between.
      "src/[...guard].js": `export default function () { this.start = performance.now(); }`,
      "src/[404].js": `export default function () { return String(performance.now() - this.start); }`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      // About the longest url Node accepts (16 KB for all headers). Looking up routes for
      // each of its 8000 segments takes several hundred milliseconds, otherwise less than one.
      const responses = inject(dir, Array(5).fill({ url: "/a".repeat(8000) }));
      assert.deepEqual(
        responses.map((r) => r.statusCode),
        Array(5).fill(404),
      );
      const duration = responses.reduce((sum, r) => sum + Number(r.body), 0);
      assert.ok(duration < 500, `${duration}ms`);
    } finally {
      removeProject(dir);
    }
  });
});

describe("semicolons in urls", () => {
  const FILES = {
    "src/[...path].js": `export default ({ request }) => [request.path, request.query];`,
    "src/admin/[...guard].js": `export default ({ reply }) => reply.code(401).send("denied");`,
    "public/file.txt": "file",
  };
  const urls = ["/a;x=1", "/a;%zz", "/a%3Bb", "/a?x=1;y", "/admin;x=1", "/file.txt;x=1"];
  const get = (options) => {
    const dir = createProject({
      ...FILES,
      "jeasx.config.js": `export default { FASTIFY_SERVER_OPTIONS: () => (${JSON.stringify(options)}) };`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      return inject(
        dir,
        urls.map((url) => ({ url })),
      ).map((r) => [r.statusCode, r.body]);
    } finally {
      removeProject(dir);
    }
  };

  test("start the query string if Fastify is configured so", () => {
    for (const options of [
      { routerOptions: { useSemicolonDelimiter: true } },
      // Deprecated, but still supported by Fastify.
      { useSemicolonDelimiter: true },
      // Fastify prefers the router options.
      { useSemicolonDelimiter: false, routerOptions: { useSemicolonDelimiter: true } },
    ]) {
      assert.deepEqual(
        get(options),
        [
          [200, '["/a",{"x":"1"}]'],
          // Malformed escapes are only rejected in the path.
          [200, '["/a",{"%zz":""}]'],
          [200, '["/a;b",{}]'],
          [200, '["/a",{"x":"1;y"}]'],
          [401, "denied"],
          [200, "file"],
        ],
        JSON.stringify(options),
      );
    }
  });

  test("belong to the path by default", () => {
    const [semicolon, malformed, ...others] = get({});
    assert.deepEqual(semicolon, [200, '["/a;x=1",{}]']);
    assert.equal(malformed[0], 400);
    assert.deepEqual(others, [
      [200, '["/a;b",{}]'],
      [200, '["/a",{"x":"1;y"}]'],
      [200, '["/admin;x=1",{}]'],
      [200, '["/file.txt;x=1",{}]'],
    ]);
  });
});

describe("replies sent without returning them", () => {
  test("stop all further routes, even if async hooks or error handlers delay the response", () => {
    const dir = createProject({
      // While these wait, reply.send() has been called, but the response isn't finished.
      "jeasx.config.js": `export default {
        FASTIFY_SERVER: (fastify) => fastify
          .addHook("onSend", async (_request, _reply, payload) => {
            await new Promise((r) => setTimeout(r, 5));
            return payload;
          })
          .setErrorHandler(async (error, _request, reply) => {
            await new Promise((r) => setTimeout(r, 5));
            reply.status(500).type("text/plain");
            return "handled " + error.message;
          }),
      };`,
      "src/sent/[index].js": `export default ({ reply }) => { reply.type("text/plain").send("sent"); };`,
      "src/stream/[index].js": SEND_STREAM,
      "src/error/[index].js": `export default ({ reply }) => { reply.send(new Error("failed")); };`,
      "src/admin/[...guard].js": `export default ({ reply }) => { reply.code(401).send("denied"); };`,
      // Routes which must never run for the requests above record that they did.
      "src/admin/[index].js": `export default ({ request }) => {
        (globalThis.ran ??= []).push(request.path);
        return "admin";
      };`,
      "src/[...path].js": `export default ({ request }) => {
        (globalThis.ran ??= []).push(request.path);
        return "fallback";
      };`,
      "src/ran/[index].js": `export default () => (globalThis.ran ?? []).join(",") || "none";`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      for (const env of [{}, { NODE_ENV: "development" }]) {
        const [sent, stream, error, admin, ran] = inject(
          dir,
          ["/sent", "/stream", "/error", "/admin", "/ran"].map((url) => ({ url })),
          env,
        );
        assert.deepEqual(
          [sent.statusCode, sent.body, sent.headers["content-type"]],
          [200, "sent", "text/plain"],
        );
        assert.deepEqual(
          [stream.statusCode, stream.body, stream.headers["content-type"]],
          [200, "ab", "text/plain"],
        );
        // reply.send(error) goes to the error handler instead of the onSend hooks.
        assert.deepEqual([error.statusCode, error.body], [500, "handled failed"]);
        // A guard which denies access stops the protected route, too.
        assert.deepEqual([admin.statusCode, admin.body], [401, "denied"]);
        assert.equal(ran.body, "none");
      }
    } finally {
      removeProject(dir);
    }
  });

  test("a hook which sends and still calls done() keeps the routes from running", () => {
    const dir = createProject({
      // Fastify skips the route if the reply is sent once the hooks are done. Without
      // async onSend hooks, reply.send() finishes right away, so the onSend hook of Jeasx
      // must not delay it. (Fastify's docs say not to call done() after sending.)
      "jeasx.config.js": `export default {
        FASTIFY_SERVER: (fastify) => fastify.addHook("onRequest", (request, reply, done) => {
          if (request.url === "/private") reply.code(401).send("denied");
          done();
        }),
      };`,
      "src/private/[index].js": `export default () => {
        globalThis.ran = true;
        return "private";
      };`,
      "src/ran/[index].js": `export default () => String(globalThis.ran ?? false);`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      for (const env of [{}, { NODE_ENV: "development" }]) {
        const [denied, ran] = inject(dir, [{ url: "/private" }, { url: "/ran" }], env);
        assert.deepEqual([denied.statusCode, denied.body], [401, "denied"]);
        assert.equal(ran.body, "false");
      }
    } finally {
      removeProject(dir);
    }
  });
});

describe("development mode", () => {
  test("reloads changed modules and picks up new routes, production doesn't", () => {
    const dir = createProject({ "src/[index].js": `export default () => "v1";` });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const steps = [
        { url: "/" },
        { url: "/new" },
        {
          write: {
            "dist/[index].js": `export default () => "v2";`,
            "dist/new/[index].js": `export default () => "new";`,
          },
        },
        { url: "/" },
        { url: "/new" },
      ];
      const { mkdirSync } = process.getBuiltinModule("node:fs");
      mkdirSync(`${dir}/dist/new`);
      const dev = inject(dir, steps, { NODE_ENV: "development" });
      assert.deepEqual(
        dev.map((r) => r.body),
        ["v1", "", "v2", "new"],
      );
      // Reset and check production uses the cached manifest only.
      assert.equal(cli(dir, ["build"]).status, 0);
      mkdirSync(`${dir}/dist/new`);
      const prod = inject(dir, steps);
      assert.deepEqual(
        prod.map((r) => r.body),
        ["v1", "", "v1", ""],
      );
    } finally {
      removeProject(dir);
    }
  });

  test("deleted routes and paths through files fall through", () => {
    const dir = createProject({
      "src/[index].js": `export default () => "home";`,
      "src/gone/[index].js": `export default () => "gone";`,
      "src/[404].js": `export default () => "404";`,
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const dev = inject(
        dir,
        [
          { url: "/gone" },
          { remove: ["dist/gone/[index].js"] },
          { url: "/gone" },
          // "dist/[index].js/x/[index].js" can't exist, as "[index].js" is a file (ENOTDIR).
          { url: "/[index].js/x" },
        ],
        { NODE_ENV: "development" },
      );
      assert.deepEqual(
        dev.map((r) => [r.statusCode, r.body]),
        [
          [200, "gone"],
          [404, "404"],
          [404, "404"],
        ],
      );
    } finally {
      removeProject(dir);
    }
  });

  test("module load errors are reported as 500", () => {
    const dir = createProject({ "src/[index].js": `export default () => "ok";` });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const { writeFileSync } = process.getBuiltinModule("node:fs");
      writeFileSync(`${dir}/dist/[index].js`, `import "./does-not-exist.js";`);
      for (const env of [{}, { NODE_ENV: "development" }]) {
        assert.equal(inject(dir, [{ url: "/" }], env)[0].statusCode, 500);
      }
    } finally {
      removeProject(dir);
    }
  });

  test("guards failing to load with a file system error are never skipped", () => {
    // The same error codes tell that a route module is missing, if they come from looking it up.
    const paths = {
      ENOENT: `"missing.json"`,
      ENOTDIR: `"jeasx.config.js/users.json"`,
      ENAMETOOLONG: `"a".repeat(300)`,
    };
    const files = {};
    for (const [code, path] of Object.entries(paths)) {
      files[`src/${code}/[...guard].js`] = `import { readFileSync } from "node:fs";
        const users = readFileSync(${path}, "utf8");
        export default ({ request, reply }) => {
          if (!users.includes(request.headers.authorization)) return reply.code(401).send("denied");
        };`;
      files[`src/${code}/[index].js`] = `export default () => "secret page";`;
      files[`public/${code}/file.txt`] = "secret file";
    }
    const dir = createProject(files);
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      const urls = Object.keys(paths).flatMap((code) => [`/${code}`, `/${code}/file.txt`]);
      for (const env of [{}, { NODE_ENV: "development" }]) {
        const responses = inject(
          dir,
          urls.map((url) => ({ url })),
          env,
        );
        urls.forEach((url, i) => {
          assert.equal(responses[i].statusCode, 500, `${url} ${JSON.stringify(env)}`);
          assert.doesNotMatch(responses[i].body, /secret/);
        });
      }
    } finally {
      removeProject(dir);
    }
  });
});

describe("project paths with special characters", () => {
  test("config, routes and files are found", () => {
    const dir = createProject(
      {
        "jeasx.config.js": `export default { FASTIFY_SERVER: (fastify) => fastify.get("/config", async () => "config") };`,
        "src/[index].js": `export default () => "home";`,
        "public/file.txt": "file",
      },
      " with space #1 100%",
    );
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      for (const env of [{}, { NODE_ENV: "development" }]) {
        const r = inject(dir, [{ url: "/" }, { url: "/config" }, { url: "/file.txt" }], env);
        assert.deepEqual(
          r.map((response) => response.body),
          ["home", "config", "file"],
        );
      }
    } finally {
      removeProject(dir);
    }
  });
});

describe("requests sent by FASTIFY_SERVER", () => {
  test("are answered like any other request, e.g. to warm up pages", () => {
    const dir = createProject({
      "jeasx.config.js": `export default {
        FASTIFY_SERVER: async (fastify) => {
          fastify.get("/custom", async () => "custom");
          globalThis.warmup = [];
          for (const url of ["/", "/file.txt", "/custom", "/missing", "//a\\\\b"]) {
            const { statusCode, body } = await fastify.inject(url);
            globalThis.warmup.push([statusCode, body]);
          }
          return fastify;
        },
      };`,
      "src/[index].js": `export default () => "home";`,
      "src/[404].js": `export default ({ request }) => "missing " + request.path;`,
      "src/[warmup].js": `export default () => globalThis.warmup;`,
      "public/file.txt": "file",
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      for (const env of [{}, { NODE_ENV: "development" }]) {
        const [warmup] = inject(dir, [{ url: "/warmup" }], env);
        assert.deepEqual(JSON.parse(warmup.body), [
          [200, "home"],
          [200, "file"],
          [200, "custom"],
          [404, "missing /missing"],
          [404, "missing /a/b"],
        ]);
      }
    } finally {
      removeProject(dir);
    }
  });
});

describe("config variants", () => {
  const variants = {
    "sync functions, options without values": `export default {
      FASTIFY_SERVER_OPTIONS: () => undefined,
      FASTIFY_SEND_OPTIONS: () => undefined,
      FASTIFY_SERVER: (fastify) => fastify.get("/extra", async () => "extra"),
    };`,
    "async functions": `export default {
      FASTIFY_SERVER_OPTIONS: async () => ({}),
      FASTIFY_SEND_OPTIONS: async () => ({}),
      FASTIFY_SERVER: async (fastify) => fastify.get("/extra", async () => "extra"),
    };`,
    "plugins registered without await": `export default {
      FASTIFY_SERVER: (fastify) => fastify.register(async (instance) => {
        await new Promise((r) => setTimeout(r, 10));
        instance.get("/extra", async () => "extra");
      }),
    };`,
  };
  for (const [name, config] of Object.entries(variants)) {
    test(name, () => {
      const dir = createProject({
        "jeasx.config.js": config,
        "src/[index].js": `export default () => "home";`,
      });
      try {
        assert.equal(cli(dir, ["build"]).status, 0);
        assert.deepEqual(
          inject(dir, [{ url: "/" }, { url: "/extra" }]).map((r) => r.body),
          ["home", "extra"],
        );
      } finally {
        removeProject(dir);
      }
    });
  }
});
