import fastifySend from "@fastify/send";
import fastify from "fastify";
import { isJsxNode, jsxToStream } from "jsx-async-runtime";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import env from "./env.js";

env();

const CWD = process.cwd();
const MANIFEST_FILE = ".jeasx.manifest.js";
const CONFIG = (await import(pathToFileURL(join(CWD, "jeasx.config.js")).href)).default;
const NODE_ENV_IS_DEVELOPMENT = process.env.NODE_ENV === "development";

// Map routes and files for non-development environments from manifest.
// Module paths are initialized at startup but overwritten
// with resolved modules upon the first request.
/**
 * @type {{
 *   routes: Record<string, string | { default: Function }>,
 *   files: Record<string, string>,
 * }}
 */
const MANIFEST = NODE_ENV_IS_DEVELOPMENT
  ? { routes: {}, files: {} }
  : (await import(pathToFileURL(join(CWD, "dist", MANIFEST_FILE)).href)).default;

// Without a prototype, lookups never return inherited keys like "constructor".
/** @type {typeof MANIFEST.routes} */
const MODULE_BY_ROUTE = Object.assign(Object.create(null), MANIFEST.routes);
/** @type {typeof MANIFEST.files} */
const FILE_BY_PATH = Object.assign(Object.create(null), MANIFEST.files);

// All config options may be sync or async functions.

// Files are passed relative to CWD, so the root must always be CWD.
/** @type {import("@fastify/send").SendOptions} */
const FASTIFY_SEND_OPTIONS = {
  ...(await CONFIG.FASTIFY_SEND_OPTIONS?.()),
  root: CWD,
};

/** @type {import("fastify").FastifyServerOptions | undefined} */
const FASTIFY_SERVER_OPTIONS = await CONFIG.FASTIFY_SERVER_OPTIONS?.();

// Create a Fastify instance. It's exported at the end of this file.
const server = fastify(FASTIFY_SERVER_OPTIONS)
  .decorateRequest("route", "")
  .decorateRequest("path", "")
  .decorateReply("file", undefined)
  .addHook("onRequest", async (request, reply) => {
    const path = decodePath(request.url);
    if (path === undefined) {
      reply.code(400).send();
      return reply;
    }
    request.path = path;
  })
  .addHook("onSend", markSendCalled)
  .addHook("onError", markSendCalled)
  .all("*", async (request, reply) => {
    const payload = await handler(request, reply);
    if (
      reply.getHeader("content-type") === undefined &&
      (typeof payload === "string" ||
        payload instanceof ReadableStream ||
        payload instanceof Uint8Array ||
        // Static files bring their own content type (or none, e.g. for 304).
        (payload instanceof Readable && payload !== reply.file?.stream))
    ) {
      reply.type("text/html; charset=utf-8");
    }
    return payload;
  });

// Marks replies once reply.send() was called.
const SEND_CALLED = Symbol("send-called");

/**
 * Marks the reply once reply.send() is called: reply.sent stays false until the
 * response is finished, e.g. while a stream or an async hook is pending.
 * Registered as onSend and onError hook (for reply.send(error)) before any hook from
 * userland, so Fastify runs it synchronously within reply.send(). Not async, as an
 * async hook would delay every reply.send().
 * @param {import("fastify").FastifyRequest} _request
 * @param {import("fastify").FastifyReply} reply
 * @param {unknown} _payloadOrError
 * @param {() => void} done
 */
function markSendCalled(_request, reply, _payloadOrError, done) {
  reply[SEND_CALLED] = true;
  done();
}

// Used as marker for static file routes.
const STATIC_FILE_ROUTE = Symbol("static-file-route");

/**
 * Resolves route modules based on the request path and executes them.
 * @param {import("fastify").FastifyRequest} request
 * @param {import("fastify").FastifyReply} reply
 */
async function handler(request, reply) {
  /** @type {unknown} */
  let response;

  // Global context object for route handlers
  /** @type {any} */
  const context = {};

  // Default props for route handlers
  const props = { request, reply };

  // Check for static file and store result for later processing.
  const file = await tryFile(request);
  reply.file = file;
  closeFileWithResponse(reply, file);

  // Execute route handlers for current request
  for (const route of generateRoutes(request.path)) {
    // Try to serve static file
    if (route === STATIC_FILE_ROUTE) {
      if (reply.file) {
        reply.status(reply.file.statusCode);
        reply.headers(reply.file.headers);
        response = reply.file.stream;
        break;
      }
      continue;
    }

    // Resolve module or path to module
    let module = MODULE_BY_ROUTE[route];

    // Skip processing if the route path was not initialized.
    if (module === undefined && !NODE_ENV_IS_DEVELOPMENT) {
      continue;
    }

    // Module was not loaded yet?
    // Errors of import() are never ignored, whatever their code is: a guard which
    // fails to load (e.g. as it can't read a file) must not be skipped.
    if (typeof module === "string") {
      // Production: Load and cache module only via pre-calculated path.
      // This avoids potential path traversal vulnerabilities caused
      // by unexpected `route` values.
      module = MODULE_BY_ROUTE[route] = await import(pathToFileURL(join(CWD, module)).href);
    } else if (module === undefined && NODE_ENV_IS_DEVELOPMENT) {
      // Only map module paths depending on `route` during development.
      const modulePath = join(CWD, "dist", `${route}.js`);
      const mtime = await getModifiedTime(modulePath);
      if (mtime === undefined) {
        continue;
      }
      if (typeof require === "function" && require.cache[modulePath]) {
        // Bun: Remove module from cache before importing
        // as query parameter for import is ignored.
        delete require.cache[modulePath];
      }
      // Use timestamp as query parameter to update modules.
      // Dynamic imports are restricted to development environments;
      // therefore, production-level path validation is not required here.
      module = await import(`${pathToFileURL(modulePath).href}?${mtime}`);
    }

    // Store current route in request.
    request.route = route;

    // Ensure module is a valid object before processing.
    if (module && typeof module === "object") {
      response =
        typeof module.default === "function"
          ? // Call functions with context as `this` and props as parameters,
            await module.default.call(context, props)
          : // otherwise return default export.
            module.default;
    }

    if (reply.sent || reply[SEND_CALLED]) {
      // The route sent the reply itself, maybe without returning it. Wait until the
      // response is finished, as Fastify would send the reply again if this handler
      // returned while the response is still pending.
      await reply;
      return;
    } else if (route.endsWith("/[404]")) {
      // Preserve existing status if a 404 page is requested directly
      // (e.g. "/a/404" answered by "/a/[404]", but not by "/[404]").
      // If no status is defined, set status to 404 automatically.
      if (
        reply.statusCode === 200 &&
        !(route.slice(0, -"[404]".length) + "404" === request.path.replace(/\/$/, ""))
      ) {
        reply.status(404);
      }
      break;
    } else if (
      typeof response === "string" ||
      response instanceof Response ||
      response instanceof Readable ||
      response instanceof ReadableStream ||
      response instanceof Uint8Array ||
      isJsxNode(response)
    ) {
      break;
    } else if (route.endsWith("/[...guard]") && isPlainObject(response)) {
      // Add object entries from guard to props
      Object.assign(props, response);
      // Props are not a response: never send them if no other route answers.
      response = undefined;
      continue;
    } else if (response == null) {
      continue;
    } else {
      break;
    }
  }
  // No route answered (or a [404] returned null): send an empty body,
  // as Fastify would serialize null as "null", and never an empty 200.
  if (response == null) {
    response = undefined;
    if (reply.statusCode === 200) {
      reply.status(404);
    }
  }

  return await renderResponse(context, response);
}

/**
 * Closes the stream of a static file once the response is finished or aborted,
 * otherwise its file handle leaks if nobody reads it. Waiting for the response
 * also covers routes which send the stream via reply.send().
 * @param {import("fastify").FastifyReply} reply
 * @param {import("@fastify/send").BaseSendResult | undefined} file
 */
function closeFileWithResponse(reply, file) {
  const close = () => {
    // Guards may drop or replace reply.file, so the original file is closed, too.
    file?.stream.destroy();
    reply.file?.stream.destroy();
  };

  // The file may fail to open while guards are still running. Without a listener, this would
  // crash the process. If the file is sent, Fastify still answers with status 500.
  file?.stream.on("error", () => {});

  // The client may be gone already, e.g. while an async hook was running or the file
  // was looked up. "close" isn't emitted again then. Only the stream tells for HTTP/2.
  const { destroyed } = /** @type {any} */ (reply.raw).stream ?? reply.raw;
  if (destroyed) {
    close();
  } else {
    reply.raw.once("close", close);
  }
}

/**
 * Returns the modification time of a route module or undefined if it doesn't exist.
 * @param {string} modulePath
 * @returns {Promise<number | undefined>}
 */
async function getModifiedTime(modulePath) {
  try {
    return (await stat(modulePath)).mtime.getTime();
  } catch (e) {
    switch (/** @type {any} */ (e)?.code) {
      case "ENOENT":
      case "ENOTDIR":
      // A path too long for the file system can't name a module either.
      case "ENAMETOOLONG":
        return undefined;
      default:
        throw e;
    }
  }
}

/**
 * Checks for an object literal (or an object without prototype),
 * so arrays, maps or class instances aren't mistaken for props.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Names of special routes which must not be requested as "/a/b/[c]".
const SPECIAL_SEGMENTS = new Set(["index", "...guard", "...path"]);

// Number of folders above the most deeply nested route, including the root,
// e.g. 3 for "/a/b/[c]". Unknown in development, as routes may be added.
const MAX_FOLDERS = NODE_ENV_IS_DEVELOPMENT
  ? Infinity
  : Math.max(1, ...Object.keys(MODULE_BY_ROUTE).map((route) => route.split("/").length - 1));

/**
 * Generates all possible routes based on the given input path.
 *
 * Example routes for "/a/b/c":
 *
 * [
 *  "/[...guard]","/a/[...guard]","/a/b/[...guard]","/a/b/c/[...guard]",
 *  STATIC_FILE_ROUTE,
 *  "/a/b/[c]","/a/b/c/[index]",
 *  "/a/b/c/[...path]","/a/b/[...path]","/a/[...path]","/[...path]",
 *  "/a/b/c/[404]","/a/b/[404]","/a/[404]","/[404]"
 * ]
 *
 * In production, guards, paths and 404s are only generated for folders which may
 * contain routes. Otherwise a long path like "/a/a/a/..." would take quadratic
 * time and block the server.
 *
 * @param {string} path
 * @returns {Generator<string | typeof STATIC_FILE_ROUTE>}
 */
function* generateRoutes(path) {
  // Transform given path into array of all its segments (up to MAX_FOLDERS).
  // "/a/b/c" => ["", "/a", "/a/b", "/a/b/c"]
  const segments = [""];
  let edgeSegment = "";
  for (const segment of path.split("/")) {
    // Ignore redundant slashes.
    if (segment !== "") {
      edgeSegment += `/${segment}`;
      if (segments.length < MAX_FOLDERS) {
        segments.push(edgeSegment);
      }
    }
  }

  // [...guard]s are pushed from root to edge.
  for (let i = 0; i < segments.length; i++) {
    yield `${segments[i]}/[...guard]`;
  }

  // Append the marker for static files
  yield STATIC_FILE_ROUTE;

  // "/a/b/c" => ["/a/b/[c]", "/a/b/c/[index]"]
  // Special routes aren't reachable by name,
  // except "/a/404", which is answered by "/a/[404]" on purpose.
  const lastSlash = edgeSegment.lastIndexOf("/") + 1;
  const lastSegment = edgeSegment.substring(lastSlash);
  // Compared in lower case for case-insensitive file systems (macOS, Windows).
  if (lastSlash > 0 && !SPECIAL_SEGMENTS.has(lastSegment.toLowerCase())) {
    yield `${edgeSegment.substring(0, lastSlash)}[${lastSegment}]`;
  }
  yield `${edgeSegment}/[index]`;

  // [...path]s are pushed from edge to root.
  for (let i = segments.length - 1; i >= 0; i--) {
    yield `${segments[i]}/[...path]`;
  }

  // [404]s are pushed from edge to root.
  for (let i = segments.length - 1; i >= 0; i--) {
    yield `${segments[i]}/[404]`;
  }
}

// Scheme and host of urls in absolute form ("http://host").
const ABSOLUTE_FORM = /^[a-z][a-z\d+.-]*:\/\/[^/]*/i;
// Repeated slashes or backslashes.
const SLASHES = /[\\/]{2,}|\\/;
// "." or ".." as a path segment.
const DOT_SEGMENT = /(^|\/)\.\.?(\/|$)/;

// End of the path in a url: start of the query string or fragment.
// Fastify can be configured to start the query string at ";", too.
const PATH_END =
  (FASTIFY_SERVER_OPTIONS?.routerOptions?.useSemicolonDelimiter ??
  FASTIFY_SERVER_OPTIONS?.useSemicolonDelimiter)
    ? /[?#;]/
    : /[?#]/;

/**
 * Extracts the path from a request url (dropping the query string and a fragment,
 * which browsers never send, but other clients may) and decodes it.
 * Backslashes become slashes (as in browsers) and repeated slashes are collapsed,
 * so a path like "//evil.com" can't be mistaken for another host, e.g. in a <base> tag.
 * Returns undefined for null bytes and "." or ".." segments, as browsers never send
 * them: ".." could escape the project directory, and "." would be resolved by the
 * file system in development, but not in production. Malformed encodings never get
 * here, as Fastify rejects them with status 400 before any hook runs. Fastify only
 * checks the path up to PATH_END, so it must be cut at the same place.
 * Urls in absolute form ("http://host/path"), which servers must accept (RFC 9112),
 * are reduced to their path; all other paths must start with a slash (e.g. not "*").
 *
 * @param {string} url
 * @returns {string | undefined}
 */
function decodePath(url) {
  // Each step only runs if needed, as most paths start with a slash,
  // contain no encoded characters and no repeated slashes.
  const index = url.search(PATH_END);
  let path = index === -1 ? url : url.slice(0, index);
  if (!path.startsWith("/")) {
    path = path.replace(ABSOLUTE_FORM, "") || "/";
  }
  if (path.includes("%")) {
    path = decodeURIComponent(path);
  }
  if (SLASHES.test(path)) {
    path = path.replace(/[\\/]+/g, "/");
  }
  if (!path.startsWith("/") || path.includes("\0") || DOT_SEGMENT.test(path)) {
    return undefined;
  }
  return path;
}

/**
 * Renders JSX as stream and applies the optional response handler to the response.
 * @param {any} context
 * @param {unknown} response
 */
async function renderResponse(context, response) {
  const payload = isJsxNode(response) ? jsxToStream.call(context, response) : response;
  // Post-process the payload with an optional response handler
  const responseHandler = context["responseHandler"];
  return typeof responseHandler === "function"
    ? await responseHandler.call(context, payload)
    : payload;
}

/**
 * Returns stream and metadata for requested file.
 * @param {import("fastify").FastifyRequest} request
 * @returns {Promise<import("@fastify/send").BaseSendResult | undefined>}
 */
async function tryFile(request) {
  // Files can only be fetched; other methods (e.g. a POST to "/index.css") are left to the routes.
  if (request.method !== "GET" && request.method !== "HEAD") {
    return undefined;
  }

  // Production: Retrieve files only from pre-initialized mapping.
  // This avoids potential path traversal vulnerabilities caused
  // by unexpected `request.path` values.
  const file = FILE_BY_PATH[request.path];
  if (file) {
    return await sendFile(request, file);
  }

  if (NODE_ENV_IS_DEVELOPMENT) {
    for (const directory of ["dist", "public"]) {
      // Don't expose compiled server routes and their other outputs (sourcemaps, CSS).
      if (directory === "dist" && isRouteOutput(request.path)) {
        continue;
      }
      try {
        if ((await stat(join(CWD, directory, request.path))).isFile()) {
          // Dynamic path loading is restricted to development environments;
          // therefore, production-level path validation is not required here.
          return await sendFile(request, `${directory}${request.path}`);
        }
      } catch {
        continue;
      }
    }
  }

  return undefined;
}

/**
 * Checks if the last segment of a path names an output of a server route,
 * e.g. "[index].js", "[index].js.map" or "[index].css": a "[" followed by "]."
 * with at least one character in between. Only the last segment counts, like
 * in the production build. The suffix after "]." isn't checked, as some file
 * systems ignore trailing dots and stream names (Windows: "[index].js.",
 * "[index].js::$DATA"). Not a regular expression, which would take quadratic
 * time on paths like "/[[[[...".
 * @param {string} path
 */
function isRouteOutput(path) {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const open = name.indexOf("[");
  return open !== -1 && name.lastIndexOf("].") > open + 1;
}

/**
 * Prepares a file for sending. Returns undefined if there is nothing to send,
 * so routes like [...path] or [404] can answer instead of the plain error page of fastifySend.
 * @param {import("fastify").FastifyRequest} request
 * @param {string} path
 * @returns {Promise<import("@fastify/send").BaseSendResult | undefined>}
 */
async function sendFile(request, path) {
  // fastifySend decodes the path, so it must be encoded.
  const result = await fastifySend(request.raw, encodeURI(path), FASTIFY_SEND_OPTIONS);
  // 404: file is missing or ignored, e.g. dotfiles by default.
  // Other errors (403 for denied dotfiles, 412, 416 for invalid ranges) belong to the file.
  if (result.type === "error" && result.statusCode === 404) {
    result.stream.destroy();
    return undefined;
  }
  return result;
}

// Enhance Fastify server from userland
/** @typedef {import("fastify").FastifyInstance} FastifyInstance */
/** @type {(fastify: FastifyInstance) => FastifyInstance | Promise<FastifyInstance>} */
const FASTIFY_SERVER = CONFIG.FASTIFY_SERVER ?? ((fastify) => fastify);

// Must stay at the end: FASTIFY_SERVER may already send requests, e.g. with inject(),
// which need all constants above.
// A Fastify instance is thenable: awaiting it loads the plugins registered so far
// and resolves to the instance itself, so further plugins and routes can still be added.
export default await FASTIFY_SERVER(server);
