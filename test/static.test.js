import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { cli, createProject, inject, removeProject, ROOT } from "./support/helpers.js";

const FILES = {
  "jeasx.config.js": `export default {
    // "root" is always replaced by the project directory.
    FASTIFY_SEND_OPTIONS: async () => ({ root: "/etc", ...(process.env.DOTFILES ? { dotfiles: process.env.DOTFILES } : {}) }),
  };`,
  "src/[404].js": `export default ({ request }) => "404 " + request.method;`,
  "src/[...path].js": `export default ({ request, reply }) => request.method === "POST" ? "post " + request.path : (reply.file ? "has file" : null);`,
  "src/index.js": `console.log("browser");`,
  // An entry point must not be imported by another one: Bun fails on the duplicate output.
  "src/page.css": `body { color: red; }`,
  "src/[page].js": `import "./page.css"; export default () => "page";`,
  "src/private/[...guard].js": `export default ({ reply }) => reply.code(401).send("denied");`,
  "public/private/secret.txt": "secret",
  // Keeps the file of a request, so a later request can check if its stream was closed.
  "src/leak/[...guard].js": `export default ({ reply }) => {
    globalThis.leakedFile = reply.file;
    return "answered by guard";
  };`,
  "src/[leak-check].js": `export default () => String(globalThis.leakedFile?.stream.destroyed);`,
  "public/leak/file.txt": "never sent",
  // A response handler of a guard also applies to static files below it.
  "src/handled/[...guard].js": `export default function () {
    this.responseHandler = async (payload) => {
      let text = "";
      for await (const chunk of payload) text += chunk;
      return text.toUpperCase();
    };
  }`,
  "public/handled/file.txt": "handled file",
  // Guards can change the headers of static files or drop them.
  "src/cached/[...guard].js": `export default ({ reply }) => {
    if (reply.file) {
      delete reply.file.headers["ETag"];
      reply.file.headers["Cache-Control"] = "public, no-cache";
    }
  };`,
  "public/cached/file.txt": "cached",
  "src/dropped/[...guard].js": `export default ({ reply }) => {
    if (reply.file) {
      reply.file.stream.destroy();
      reply.file = undefined;
    }
  };`,
  "public/dropped/robots.txt": "robots",
  "public/style.css": "body{}",
  "public/index.js": "public wins never",
  "public/a b.txt": "spaced",
  "public/ümlaut.txt": "umlaut",
  "public/nested/deep/file.txt": "deep",
  "public/.hidden": "hidden",
  "public/.env": "SECRET=1",
  "public/.git/config": "[core]",
  "public/.well-known/security.txt": "security",
  "public/[route].txt": "brackets in public",
  "public/a#b.txt": "hash",
  "public/100%.txt": "percent",
  "public/a?b.txt": "question",
  "public/LICENSE": "no extension",
  "public/folder/index.html": "folder index",
  "public/empty.txt": "",
  "public/[x].js": "public brackets",
  "public/range.txt": "0123456789",
  // Files and routes with the same path.
  "public/clash.txt": "file wins",
  "src/[clash.txt].js": `export default () => "named route";`,
  "public/both": "file wins too",
  "src/both/[index].js": `export default () => "index route";`,
};

for (const mode of ["production", "development"]) {
  describe(`static files (${mode})`, () => {
    let dir;
    const env = mode === "development" ? { NODE_ENV: "development" } : {};
    const get = (url, extra = {}, e = {}) => inject(dir, [{ url, ...extra }], { ...env, ...e })[0];

    before(() => {
      dir = createProject(FILES);
      assert.equal(cli(dir, ["build"]).status, 0);
    });
    after(() => removeProject(dir));

    test("serves files from public and dist", () => {
      const css = get("/style.css");
      assert.deepEqual([css.statusCode, css.body], [200, "body{}"]);
      assert.match(css.headers["content-type"], /^text\/css/);
      assert.ok(css.headers.etag);
      assert.ok(css.headers["last-modified"]);
      // dist wins over public.
      const js = get("/index.js");
      assert.equal(js.statusCode, 200);
      assert.match(js.body, /browser/);
      assert.match(js.headers["content-type"], /javascript/);
      assert.equal(get("/a%20b.txt").body, "spaced");
      assert.equal(get("/%C3%BCmlaut.txt").body, "umlaut");
      assert.equal(get("/nested/deep/file.txt").body, "deep");
      assert.equal(get("/nested//deep/file.txt?x=1").body, "deep");
      // Characters which have a meaning in urls.
      assert.equal(get("/a%23b.txt").body, "hash");
      assert.equal(get("/100%25.txt").body, "percent");
      assert.equal(get("/a%3Fb.txt").body, "question");
      // Static files never get the html content type of routes.
      const license = get("/LICENSE");
      assert.deepEqual([license.statusCode, license.body], [200, "no extension"]);
      assert.doesNotMatch(String(license.headers["content-type"]), /text\/html/);
      // Files in public may contain brackets.
      assert.equal(get("/[route].txt").body, "brackets in public");
    });

    test("only files are served: no folder index, no trailing slash", () => {
      for (const url of ["/folder", "/folder/", "/style.css/"]) {
        const response = get(url);
        assert.deepEqual([response.statusCode, response.body], [404, "404 GET"], url);
      }
      assert.equal(get("/folder/index.html").body, "folder index");
    });

    test("empty files are served", () => {
      const empty = get("/empty.txt");
      assert.deepEqual([empty.statusCode, empty.body], [200, ""]);
      assert.match(empty.headers["content-type"], /^text\/plain/);
    });

    test("files in public may be named like compiled routes", () => {
      assert.equal(get("/[x].js").body, "public brackets");
    });

    test("static files take precedence over all routes but guards", () => {
      assert.equal(get("/clash.txt").body, "file wins");
      assert.equal(get("/both").body, "file wins too");
      assert.deepEqual(
        [get("/private/secret.txt").statusCode, get("/private/secret.txt").body],
        [401, "denied"],
      );
      // Directories aren't files.
      assert.equal(get("/nested").body, "404 GET");
    });

    test("file streams are closed if a route answers instead of the file", () => {
      const [guarded, check] = inject(
        dir,
        [{ url: "/leak/file.txt" }, { url: "/leak-check" }],
        env,
      );
      assert.equal(guarded.body, "answered by guard");
      assert.equal(check.body, "true");
    });

    test("HEAD, conditional and range requests", () => {
      const head = get("/style.css", { method: "HEAD" });
      assert.deepEqual([head.statusCode, head.body], [200, ""]);
      const etag = get("/style.css").headers.etag;
      const notModified = get("/style.css", { headers: { "if-none-match": etag } });
      assert.deepEqual([notModified.statusCode, notModified.body], [304, ""]);
      assert.equal(notModified.headers["content-type"], undefined);
      const range = get("/style.css", { headers: { range: "bytes=0-3" } });
      assert.deepEqual([range.statusCode, range.body], [206, "body"]);
      const invalid = get("/style.css", { headers: { range: "bytes=999-" } });
      assert.equal(invalid.statusCode, 416);
      // Errors of fastifySend other than 404 belong to the file.
      assert.equal(get("/style.css", { headers: { "if-match": '"other"' } }).statusCode, 412);
    });

    test("more range and conditional requests", () => {
      // Multiple ranges aren't combined into a multipart response.
      const multiple = get("/range.txt", { headers: { range: "bytes=0-1,3-4" } });
      assert.equal(multiple.statusCode, 200);
      assert.equal(multiple.body, "0123456789");
      const headRange = get("/range.txt", { method: "HEAD", headers: { range: "bytes=2-4" } });
      assert.deepEqual(
        [headRange.statusCode, headRange.body, headRange.headers["content-range"]],
        [206, "", "bytes 2-4/10"],
      );
      const lastModified = get("/range.txt").headers["last-modified"];
      const notModified = get("/range.txt", { headers: { "if-modified-since": lastModified } });
      assert.deepEqual([notModified.statusCode, notModified.body], [304, ""]);
      const modified = get("/range.txt", {
        headers: { "if-modified-since": new Date(0).toUTCString() },
      });
      assert.deepEqual([modified.statusCode, modified.body], [200, "0123456789"]);
    });

    test("other methods are passed to routes", () => {
      const post = get("/style.css", { method: "POST" });
      assert.deepEqual([post.statusCode, post.body], [200, "post /style.css"]);
    });

    test("response handlers of guards apply to static files", () => {
      const response = get("/handled/file.txt");
      assert.deepEqual([response.statusCode, response.body], [200, "HANDLED FILE"]);
      // The headers of the file are kept.
      assert.match(response.headers["content-type"], /^text\/plain/);
    });

    test("static files are served for urls in absolute form", () => {
      const response = get("http://evil.example/style.css", { raw: true });
      assert.deepEqual([response.statusCode, response.body], [200, "body{}"]);
    });

    test("guards can change the headers of static files or drop them", () => {
      const cached = get("/cached/file.txt");
      assert.deepEqual(
        [cached.body, cached.headers.etag, cached.headers["cache-control"]],
        ["cached", undefined, "public, no-cache"],
      );
      const dropped = get("/dropped/robots.txt");
      assert.deepEqual([dropped.statusCode, dropped.body], [404, "404 GET"]);
    });

    test("missing files fall through to routes", () => {
      assert.deepEqual(
        [get("/missing.txt").statusCode, get("/missing.txt").body],
        [404, "404 GET"],
      );
    });

    test("compiled server routes and their outputs are hidden", () => {
      // Trailing dots and stream names are ignored by some file systems (Windows).
      for (const url of [
        "/[page].js",
        "/[page].css",
        "/[404].js",
        "/.jeasx.manifest.js",
        "/[page].js.map",
        "/[page].js.",
        "/[page].js::$DATA",
      ]) {
        const response = get(url);
        assert.equal(response.statusCode, 404, url);
        assert.equal(response.body, "404 GET", url);
      }
    });

    test("dotfiles are ignored by default and configurable", () => {
      assert.equal(get("/.hidden").body, "404 GET");
      assert.equal(get("/.well-known/security.txt").body, "404 GET");
      assert.equal(get("/.hidden", {}, { DOTFILES: "allow" }).body, "hidden");
      assert.equal(get("/.well-known/security.txt", {}, { DOTFILES: "allow" }).body, "security");
      assert.equal(get("/.hidden", {}, { DOTFILES: "deny" }).statusCode, 403);
      // Files in dot folders and secrets in public aren't served either.
      assert.equal(get("/.git/config").body, "404 GET");
      assert.equal(get("/.env").body, "404 GET");
    });
  });
}

describe("files in folders named like routes", () => {
  test("are served, as only the last path segment counts", () => {
    const dir = createProject({ "src/[404].js": `export default () => "404";` });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      // E.g. written by a bundler plugin; the manifest is built again to include it.
      mkdirSync(join(dir, "dist", "[x].d"));
      writeFileSync(join(dir, "dist", "[x].d", "style.css"), "body{}");
      assert.equal(
        spawnSync(process.execPath, [join(ROOT, "build-manifest.js")], { cwd: dir }).status,
        0,
      );
      for (const env of [{}, { NODE_ENV: "development" }]) {
        const [file, route] = inject(
          dir,
          [{ url: "/[x].d/style.css" }, { url: "/[x].d/[index].js" }],
          env,
        );
        assert.deepEqual([file.statusCode, file.body], [200, "body{}"]);
        assert.equal(route.body, "404");
      }
    } finally {
      removeProject(dir);
    }
  });
});

describe("static files added after build", () => {
  test("are served in development only; symlinks are skipped by the manifest", () => {
    const dir = createProject({
      "public/a.txt": "a",
      "src/[404].js": `export default () => "404";`,
    });
    try {
      writeFileSync(join(dir, "target.txt"), "linked");
      mkdirSync(join(dir, "public", "dir"));
      symlinkSync(join(dir, "target.txt"), join(dir, "public", "link.txt"));
      assert.equal(cli(dir, ["build"]).status, 0);
      writeFileSync(join(dir, "public", "later.txt"), "later");
      writeFileSync(join(dir, "dist", "[x].txt"), "compiled output");
      const steps = ["/a.txt", "/later.txt", "/link.txt", "/[x].txt"].map((url) => ({ url }));
      assert.deepEqual(
        inject(dir, steps, { NODE_ENV: "development" }).map((r) => r.body),
        ["a", "later", "linked", "404"],
      );
      assert.deepEqual(
        inject(dir, steps).map((r) => r.body),
        ["a", "404", "404", "404"],
      );
    } finally {
      removeProject(dir);
    }
  });
});

describe("files removed after build", () => {
  test("are not served from the stale manifest, routes answer instead", () => {
    const dir = createProject({
      "src/[404].js": `export default () => "404 route";`,
      "src/index.js": `console.log("browser");`,
      "public/gone.txt": "gone",
    });
    try {
      assert.equal(cli(dir, ["build"]).status, 0);
      // The manifest still references both files, but they are gone.
      rmSync(join(dir, "public", "gone.txt"));
      rmSync(join(dir, "dist", "index.js"));
      const steps = [{ url: "/gone.txt" }, { url: "/index.js" }];
      for (const env of [{}, { NODE_ENV: "development" }]) {
        const responses = inject(dir, steps, env);
        assert.deepEqual(
          responses.map((r) => [r.statusCode, r.body]),
          [
            [404, "404 route"],
            [404, "404 route"],
          ],
          env.NODE_ENV ?? "production",
        );
      }
    } finally {
      removeProject(dir);
    }
  });
});
