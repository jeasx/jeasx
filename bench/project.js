// Fixture of a realistic Jeasx app: guards, a JSX layout with components,
// a JSON API, dynamic [...path] routes, static files and a [404] page.

const LAYOUT = `
export default function Layout({ title, children }) {
  return (
    <>
      {"<!DOCTYPE html>"}
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <title>{title}</title>
          <link rel="stylesheet" href="/css/index.css" />
        </head>
        <body>
          <header><nav>{["Home", "Products", "Blog", "About"].map((n) => <a href={"/" + n.toLowerCase()}>{n}</a>)}</nav></header>
          <main>{children}</main>
          <footer>&copy; Bench</footer>
        </body>
      </html>
    </>
  );
}`;

const PRODUCTS = `export const PRODUCTS = Array.from({ length: 50 }, (_, i) => ({
  id: i + 1,
  name: "Product " + (i + 1) + " <special & escaped>",
  price: (i * 7.31 + 3).toFixed(2),
  tags: ["alpha", "beta", "gamma"].slice(0, (i % 3) + 1),
}));`;

export const FILES = {
  "src/components/Layout.jsx": LAYOUT,
  "src/components/products.js": PRODUCTS,

  // Root guard: adds props for every request, like a session lookup.
  "src/routes/[...guard].js": `export default function ({ request }) {
    this.user = request.headers["x-user"] ?? "anonymous";
    return { user: this.user };
  }`,

  // Small page.
  "src/routes/[index].jsx": `import Layout from "../components/Layout.jsx";
  export default function ({ user }) {
    return <Layout title="Home"><h1>Hello {user}</h1><p>Welcome.</p></Layout>;
  }`,

  // Larger page with a table, async component and a response handler.
  "src/routes/products/[index].jsx": `import Layout from "../../components/Layout.jsx";
  import { PRODUCTS } from "../../components/products.js";
  async function Row({ product }) {
    await null;
    return <tr><td>{product.id}</td><td>{product.name}</td><td>{product.price}</td>
      <td>{product.tags.map((t) => <span class="tag">{t}</span>)}</td></tr>;
  }
  export default function () {
    this.responseHandler = (payload) => payload;
    return <Layout title="Products"><table>{PRODUCTS.map((p) => <Row product={p} />)}</table></Layout>;
  }`,

  // Nested guard + dynamic catch-all, e.g. a blog.
  "src/routes/blog/[...guard].js": `export default function () { return { section: "blog" }; }`,
  "src/routes/blog/[...path].jsx": `import Layout from "../../components/Layout.jsx";
  export default function ({ request, section }) {
    const slug = request.path.split("/").pop();
    return <Layout title={slug}><article><h1>{section}: {slug}</h1>
      {Array.from({ length: 10 }, (_, i) => <p>Paragraph {i} of {slug}.</p>)}</article></Layout>;
  }`,

  // JSON API with a named route.
  "src/routes/api/[products].js": `import { PRODUCTS } from "../../components/products.js";
  export default function ({ reply }) {
    reply.header("cache-control", "no-store");
    return PRODUCTS.slice(0, 10);
  }`,

  // Plain string route.
  "src/routes/[health].js": `export default () => "ok";`,

  "src/routes/[404].jsx": `import Layout from "../components/Layout.jsx";
  export default () => <Layout title="Not found"><h1>404</h1></Layout>;`,

  "public/css/index.css": "body{margin:0;font-family:sans-serif}\n".repeat(50),
  "public/favicon.ico": "x".repeat(1024),
};

/**
 * Scenarios, each a fastify inject request. A weight > 1 makes it more frequent in "mixed".
 * @type {Array<{ name: string, request: object, status: number, weight: number }>}
 */
export const SCENARIOS = [
  { name: "string route", request: { url: "/health" }, status: 200, weight: 1 },
  { name: "jsx small page", request: { url: "/?q=1" }, status: 200, weight: 4 },
  { name: "jsx large page", request: { url: "/products" }, status: 200, weight: 2 },
  {
    name: "nested guard + path",
    request: { url: "/blog/2026/12/hello-world" },
    status: 200,
    weight: 3,
  },
  { name: "json api", request: { url: "/api/products" }, status: 200, weight: 2 },
  { name: "static file", request: { url: "/css/index.css" }, status: 200, weight: 3 },
  { name: "not found", request: { url: "/does/not/exist/at/all" }, status: 404, weight: 1 },
  {
    name: "encoded path",
    request: { url: "/blog/caf%C3%A9//na%C3%AFve?x=%20" },
    status: 200,
    weight: 1,
  },
];
