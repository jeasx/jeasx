import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { cli, createProject, inject, removeProject } from "./support/helpers.js";

// Collects a JSX stream; jsx-async-runtime emits string chunks.
const COLLECT = /* js */ `async function collect(stream) {
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
}`;

const FILES = {
  "src/[...guard].jsx": /* jsx */ `export default function ({ request }) {
    this.site = "Expo";
    if (request.path === "/locked") return <p>locked</p>;
  }`,
  "src/[404].jsx": /* jsx */ `export default ({ request }) => <h1>Not found: {request.path}</h1>;`,
  "src/Layout.jsx": /* jsx */ `import { html } from "jsx-async-runtime";
    export default function Layout({ title, children }) {
    return (
      <>
        {html("<!DOCTYPE html>")}
        <html lang="en">
          <head><title>{title} - {this.site}</title></head>
          <body>{children}</body>
        </html>
      </>
    );
  }`,
  "src/layout/[index].jsx": /* jsx */ `import Layout from "../Layout";
    export default () => <Layout title="Home"><main>content</main></Layout>;`,
  "src/attributes/[index].jsx": /* jsx */ `export default () => (
    <div id="x" class={["a", "b"].join(" ")} hidden={true} inert={false} data-n={1} style="color:red">
      <input disabled /><br />
    </div>
  );`,
  "src/escape/[index].jsx": /* jsx */ `import { html } from "jsx-async-runtime";
    export default () => <p title={'"q"'}>{"<b>&</b>"}{html("<i>raw</i>")}</p>;`,
  "src/fragment/[index].jsx": /* jsx */ `export default () => <>{["a", null, false, undefined, 0, "b"]}{[1, 2].map((n) => <i>{n}</i>)}</>;`,
  "src/async/[index].jsx": /* jsx */ `async function Data({ ms, value }) {
      await new Promise((r) => setTimeout(r, ms));
      return <b>{value}</b>;
    }
    export default async () => {
      await new Promise((r) => setTimeout(r, 5));
      return <p><Data ms={20} value="slow" /><Data ms={1} value="fast" /></p>;
    };`,
  "src/iterables/[index].jsx": /* jsx */ `async function* Rows() {
      for (const n of [1, 2, 3]) {
        await new Promise((r) => setTimeout(r, 1));
        yield <li>{n}</li>;
      }
    }
    const stream = () => new ReadableStream({
      start(c) { c.enqueue("<b>"); c.enqueue("words"); c.close(); },
    });
    export default () => <div><ul><Rows /></ul><p>{stream()}</p></div>;`,
  "src/context/[index].jsx": /* jsx */ `function Card() { return <span>{this.theme} on {this.site}</span>; }
    function Page({ children }) { return <section>{children}</section>; }
    export default function ({ request }) {
      this.theme = request.query.theme ?? "light";
      return <Page><Card /></Page>;
    }`,
  "src/interceptor/[index].jsx": /* jsx */ `import { html, isJsxNode, jsxToString } from "jsx-async-runtime";
    async function NoStyles({ children }) {
      const context = Object.create(this);
      context.jsxToString = (element) => {
        if (isJsxNode(element) && element.props?.style !== undefined) {
          const { style, ...props } = element.props;
          return jsxToString.call(context, { ...element, props });
        }
        return jsxToString.call(context, element);
      };
      return html(await jsxToString.call(context, <>{children}</>));
    }
    export default () => <div><NoStyles><p style="color:red">inside</p></NoStyles><p style="color:blue">outside</p></div>;`,
  "src/handler/[index].jsx": /* jsx */ `${COLLECT}
    export default function ({ request }) {
      this.responseHandler = async (payload) => {
        const kind = payload instanceof ReadableStream ? "stream" : typeof payload;
        return kind + ":" + (await collect(payload)).toUpperCase();
      };
      return <p>{this.site}</p>;
    }`,
  "src/handler-passthrough/[index].jsx": /* jsx */ `export default function () {
    this.responseHandler = (payload) => payload;
    return <p>untouched</p>;
  }`,
  "src/handler-guard/[...guard].js": /* js */ `${COLLECT}
    export default function () {
      this.responseHandler = async (payload) => "<!-- wrapped -->" + (typeof payload === "string" ? payload : await collect(payload));
    }`,
  "src/handler-guard/[index].jsx": /* jsx */ `export default () => <p>jsx</p>;`,
  "src/handler-guard/[text].js": /* js */ `export default () => "text";`,
  "src/[sitemap.xml].jsx": /* jsx */ `import { html } from "jsx-async-runtime";
    export default function ({ reply }) {
      reply.type("text/xml; charset=utf-8");
      return <>{html('<?xml version="1.0" encoding="UTF-8"?>')}<urlset><url><loc>https://example.com/</loc></url></urlset></>;
    }`,
  "src/status/[index].jsx": /* jsx */ `export default ({ reply }) => { reply.status(201).header("x-custom", "yes"); return <p>created</p>; };`,
  "src/boundary/[index].jsx": /* jsx */ `import { html, jsxToString } from "jsx-async-runtime";
    async function ErrorBoundary({ fallback, children }) {
      try {
        return html(await jsxToString.call(this, children));
      } catch {
        return fallback;
      }
    }
    async function Weather() {
      await new Promise((r) => setTimeout(r, 5));
      throw new Error("API down");
    }
    export default () => (
      <main>
        <h1>Page</h1>
        <ErrorBoundary fallback={<p>Weather unavailable</p>}><Weather /></ErrorBoundary>
        <footer>end</footer>
      </main>
    );`,
  "src/late-status/[index].jsx": /* jsx */ `async function Late({ reply }) {
      await new Promise((r) => setTimeout(r, 50));
      reply.status(500).header("x-late", "yes");
      return <b>late</b>;
    }
    export default ({ reply }) => <p>start <Late reply={reply} /></p>;`,
  "src/promises/[index].jsx": /* jsx */ `const load = (value) => new Promise((r) => setTimeout(() => r(value), 5));
    export default () => (
      <div data-props={{ start: 5, label: "<x>" }}>
        <img src={load("/a.png")} />
        <p>{load("greeting")}</p>
      </div>
    );`,
  "src/handler-type/[index].jsx": /* jsx */ `export default function ({ request, reply }) {
    if (request.query.type) reply.type(request.query.type);
    this.responseHandler = () => "seen: " + reply.getHeader("content-type");
    return <p>x</p>;
  }`,
  "src/error-before/[index].jsx": /* jsx */ `export default async () => { throw new Error("before"); };`,
  "src/error-component/[index].jsx": /* jsx */ `function Broken() { throw new Error("during"); }
    export default () => <div><p>start</p><Broken /></div>;`,
  "src/error-streaming/[index].jsx": /* jsx */ `async function Broken() {
      await new Promise((r) => setTimeout(r, 50));
      throw new Error("during");
    }
    export default () => <div><p>start</p><Broken /></div>;`,
};

for (const mode of ["production", "development"]) {
  describe(`jsx (${mode})`, () => {
    let dir;
    const env = mode === "development" ? { NODE_ENV: "development" } : {};
    const get = (url, extra = {}) => inject(dir, [{ url, ...extra }], env)[0];

    before(() => {
      dir = createProject(FILES);
      const result = cli(dir, ["build"]);
      assert.equal(result.status, 0, result.stderr);
    });
    after(() => removeProject(dir));

    test("renders components with children and a layout", () => {
      const response = get("/layout");
      assert.equal(response.statusCode, 200);
      assert.equal(response.headers["content-type"], "text/html; charset=utf-8");
      assert.equal(
        response.body,
        '<!DOCTYPE html><html lang="en"><head><title>Home - Expo</title></head><body><main>content</main></body></html>',
      );
    });

    // Only real boolean attributes: enumerated ones like draggable or aria-* treat "false" as a value.
    test("renders attributes, void elements and booleans", () => {
      assert.equal(
        get("/attributes").body,
        '<div id="x" class="a b" hidden data-n="1" style="color:red"><input disabled><br></div>',
      );
    });

    test("escapes text and attributes, but not html()", () => {
      assert.equal(get("/escape").body, '<p title="&quot;q&quot;">&lt;b&gt;&amp;&lt;/b&gt;<i>raw</i></p>');
    });

    test("renders fragments and arrays, skipping null, false and undefined", () => {
      assert.equal(get("/fragment").body, "a0b<i>1</i><i>2</i>");
    });

    test("renders async routes and components in order", () => {
      assert.equal(get("/async").body, "<p><b>slow</b><b>fast</b></p>");
    });

    test("renders async generators and ReadableStreams as children", () => {
      assert.equal(get("/iterables").body, "<div><ul><li>1</li><li>2</li><li>3</li></ul><p>&lt;b&gt;words</p></div>");
    });

    test("shares the this context between guards, routes and nested components", () => {
      assert.equal(get("/context").body, "<section><span>light on Expo</span></section>");
      assert.equal(get("/context?theme=dark").body, "<section><span>dark on Expo</span></section>");
    });

    test("this.jsxToString can be overridden in a child context", () => {
      assert.equal(get("/interceptor").body, '<div><p>inside</p><p style="color:blue">outside</p></div>');
    });

    test("a guard can answer with JSX", () => {
      const response = get("/locked");
      assert.deepEqual([response.statusCode, response.body], [200, "<p>locked</p>"]);
    });

    test("a JSX [404] page", () => {
      const response = get("/nowhere");
      assert.deepEqual([response.statusCode, response.body], [404, "<h1>Not found: /nowhere</h1>"]);
    });

    test("response handlers receive JSX as a ReadableStream of strings", () => {
      assert.equal(get("/handler").body, "stream:<P>EXPO</P>");
      const passthrough = get("/handler-passthrough");
      assert.equal(passthrough.body, "<p>untouched</p>");
      assert.equal(passthrough.headers["content-type"], "text/html; charset=utf-8");
    });

    test("a response handler set by a guard applies to all routes below", () => {
      assert.equal(get("/handler-guard").body, "<!-- wrapped --><p>jsx</p>");
      assert.equal(get("/handler-guard/text").body, "<!-- wrapped -->text");
    });

    test("routes named like files keep their content type", () => {
      const response = get("/sitemap.xml");
      assert.equal(response.headers["content-type"], "text/xml; charset=utf-8");
      assert.equal(
        response.body,
        '<?xml version="1.0" encoding="UTF-8"?><urlset><url><loc>https://example.com/</loc></url></urlset>',
      );
    });

    test("status and headers set before rendering are kept", () => {
      const response = get("/status");
      assert.deepEqual([response.statusCode, response.headers["x-custom"], response.body], [201, "yes", "<p>created</p>"]);
    });

    test("an error boundary renders a fallback while the page keeps streaming", () => {
      assert.equal(get("/boundary").body, "<main><h1>Page</h1><p>Weather unavailable</p><footer>end</footer></main>");
    });

    test("status and headers can't be changed once streaming has started", () => {
      // A real request, as inject() waits for the whole response before sending headers.
      const response = get("/late-status", { raw: true });
      assert.deepEqual([response.statusCode, response.headers["x-late"]], [200, undefined]);
      assert.equal(response.body, "<p>start <b>late</b></p>");
    });

    test("promises as children and attributes, objects in data attributes", () => {
      assert.equal(
        get("/promises").body,
        '<div data-props="{&quot;start&quot;:5,&quot;label&quot;:&quot;&lt;x&gt;&quot;}"><img src="/a.png"><p>greeting</p></div>',
      );
    });

    test("response handlers see no content type unless the route sets one", () => {
      // Jeasx sets the default html type after the response handler.
      const fallback = get("/handler-type");
      assert.deepEqual([fallback.body, fallback.headers["content-type"]], ["seen: undefined", "text/html; charset=utf-8"]);
      assert.equal(get("/handler-type?type=text/plain").body, "seen: text/plain");
    });

    test("errors before rendering answer with 500", () => {
      assert.equal(get("/error-before").statusCode, 500);
    });

    test("errors in the first chunk answer with 500", () => {
      assert.equal(get("/error-component").statusCode, 500);
    });

    test("errors while streaming end the response after the markup sent so far", () => {
      const response = get("/error-streaming", { raw: true });
      // Status and headers are already sent once streaming starts.
      assert.equal(response.statusCode, 200);
      assert.match(response.body, /^<div><p>start<\/p>/);
      assert.doesNotMatch(response.body, /<\/div>/);
      // The connection is aborted, so clients can tell the page is incomplete.
      assert.equal(response.complete, false);
    });
  });
}
