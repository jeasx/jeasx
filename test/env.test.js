import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, test } from "node:test";
import { cleanEnv, createProject, removeProject, ROOT } from "./support/helpers.js";

const VARS = ["A", "B", "C", "D", "E", "F", "G", "H"];
const SCRIPT = `import env from ${JSON.stringify(join(ROOT, "env.js"))};
env();
console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(VARS)}.map((k) => [k, process.env[k]]))));`;

function loadEnv(files, env = {}) {
  const dir = createProject(files);
  try {
    // Bun loads .env files on its own at startup with other rules, so disable it to test env().
    const args = process.versions.bun
      ? ["--no-env-file", "-e", SCRIPT]
      : ["--input-type=module", "-e", SCRIPT];
    const result = spawnSync(process.execPath, args, {
      cwd: dir,
      env: cleanEnv(env),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  } finally {
    removeProject(dir);
  }
}

describe("env", () => {
  test("does nothing without .env files", () => {
    assert.deepEqual(loadEnv({}), {});
  });

  test("loads files in order of precedence without overwriting", () => {
    const files = {
      ".env.test.local": "A=test.local",
      ".env.test": "A=test\nB=test",
      ".env.local": "A=local\nB=local\nC=local",
      ".env": "A=env\nB=env\nC=env\nD=env",
      ".env.defaults": "A=defaults\nB=defaults\nC=defaults\nD=defaults\nE=defaults",
    };
    assert.deepEqual(loadEnv(files, { NODE_ENV: "test", F: "process" }), {
      A: "test.local",
      B: "test",
      C: "local",
      D: "env",
      E: "defaults",
      F: "process",
    });
    // Without NODE_ENV, environment specific files are ignored.
    assert.deepEqual(loadEnv(files), {
      A: "local",
      B: "local",
      C: "local",
      D: "env",
      E: "defaults",
    });
    // Variables from the environment always win.
    assert.equal(loadEnv(files, { NODE_ENV: "test", A: "process" }).A, "process");
  });

  test("NODE_ENV from a file doesn't select environment files", () => {
    assert.deepEqual(loadEnv({ ".env": "NODE_ENV=test", ".env.test": "A=test" }), {});
  });

  test("parses quotes, multiline values, export, comments and empty values", () => {
    const env = loadEnv({
      ".env": [
        "# a comment",
        "A='single quoted # not a comment'",
        'B="double quoted"',
        "C=unquoted # trailing comment",
        "export D=exported",
        'E="line 1\nline 2"',
        "F=",
        "G = spaced",
        "H=a=b=c",
      ].join("\n"),
    });
    assert.deepEqual(env, {
      A: "single quoted # not a comment",
      B: "double quoted",
      C: "unquoted",
      D: "exported",
      E: "line 1\nline 2",
      F: "",
      G: "spaced",
      H: "a=b=c",
    });
  });

  test("an empty NODE_ENV loads no environment specific files", () => {
    assert.deepEqual(
      loadEnv({ ".env..local": "A=wrong", ".env.": "B=wrong", ".env": "C=env" }, { NODE_ENV: "" }),
      { C: "env" },
    );
  });
});
