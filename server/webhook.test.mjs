import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const projectRoot = resolve(import.meta.dirname, "..");

test("server refuses SQLite fallback when DATABASE_URL is missing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "casa-de-natal-no-sqlite-fallback-"));
  const sqlitePath = join(directory, "must-not-be-created.sqlite");
  const child = spawn(process.execPath, ["server/server.mjs"], {
    cwd: projectRoot,
    env: {
      ...process.env,
      DATABASE_URL: "",
      DATABASE_PATH: sqlitePath
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { output += chunk; });

  try {
    const [exitCode] = await once(child, "exit");
    assert.notEqual(exitCode, 0);
    assert.match(output, /DATABASE_URL/);
    assert.equal(existsSync(sqlitePath), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
