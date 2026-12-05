import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { supervise } from "../scripts/dev.mjs";

const run = promisify(execFile);
async function scratch(t) {
  const directory = await mkdtemp(join(import.meta.dirname, "script-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
const script = (name) => resolve(import.meta.dirname, "../scripts", name);

test("asset compression replaces whole gzip files and removes obsolete representations on rebuild", async (t) => {
  const cwd = await scratch(t);
  const assets = join(cwd, "dist", "assets");
  await mkdir(join(assets, "folder.css"), { recursive: true });
  const path = join(assets, "bundle.js");
  const compress = () =>
    run(process.execPath, [script("compress-assets.mjs")], { cwd });
  for (const text of ["x".repeat(4096), "y".repeat(2048)]) {
    await writeFile(path, text);
    await compress();
    assert.equal(gunzipSync(await readFile(path + ".gz")).toString(), text);
  }
  for (const content of ["small", randomBytes(4096)]) {
    await writeFile(path + ".gz", "old");
    await writeFile(path, content);
    await compress();
    assert.deepEqual((await readdir(assets)).sort(), [
      "bundle.js",
      "folder.css",
    ]);
  }
});

test("dev supervisor reports a signal exit and force-stops only children that missed the shutdown deadline", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const parent = new EventEmitter();
  const children = Array.from({ length: 2 }, () => {
    const child = new EventEmitter();
    child.kill = t.mock.fn();
    return child;
  });
  supervise(children, parent);
  children[0].emit("close", null, "SIGTERM");
  assert.equal(parent.exitCode, 128 + constants.signals.SIGTERM);
  assert.equal(children[0].kill.mock.callCount(), 0);
  assert.deepEqual(children[1].kill.mock.calls[0].arguments, []);
  parent.emit("SIGINT");
  t.mock.timers.tick(5000);
  assert.deepEqual(
    children[1].kill.mock.calls.map((call) => call.arguments),
    [[], ["SIGKILL"]],
  );
  children[1].emit("close", null, "SIGKILL");
  assert.equal(parent.listenerCount("SIGINT"), 0);
  assert.equal(parent.listenerCount("SIGTERM"), 0);
});

test("AWS verification leaves missing databases and missing encryption keys untouched", async (t) => {
  const cwd = await scratch(t);
  const data = join(cwd, "data");
  const verify = () =>
    run(process.execPath, [script("verify-aws.mjs")], {
      cwd,
      env: { ...process.env, DATA_DIR: data, ENCRYPTION_KEY: "" },
    });
  await assert.rejects(
    verify(),
    (error) => error.code === 1 && /DATA_DIR/.test(error.stderr),
  );
  assert.deepEqual(await readdir(cwd), []);
  await mkdir(data);
  await writeFile(join(data, "panel.sqlite"), "");
  await assert.rejects(
    verify(),
    (error) => error.code === 1 && /ENCRYPTION_KEY/.test(error.stderr),
  );
  assert.deepEqual(await readdir(data), ["panel.sqlite"]);
});
