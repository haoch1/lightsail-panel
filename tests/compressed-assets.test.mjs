import assert from "node:assert/strict";
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import express from "express";
import { compressedAssets } from "../server/compressed-assets.mjs";

test("precompressed assets negotiate validators, HEAD and a missing sidecar", async (t) => {
  const dir = mkdtempSync(join(import.meta.dirname, ".assets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "bundle.js");
  const plain = Buffer.from("export const message = 'hello';\n".repeat(8));
  const gzip = gzipSync(plain);
  writeFileSync(file, plain);
  writeFileSync(file + ".gz", gzip);
  writeFileSync(join(dir, "orphan.js.gz"), gzip);
  const app = express();
  app.use(compressedAssets(dir), express.static(dir));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const read = (headers, method = "GET", path = "/bundle.js") =>
    new Promise((resolve, reject) => {
      const req = get(
        {
          hostname: "127.0.0.1",
          port: server.address().port,
          path,
          headers,
          method,
          agent: false,
        },
        (res) => {
          const data = [];
          res.on("error", reject);
          res.on("data", (chunk) => data.push(chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(data),
            }),
          );
        },
      );
      req.on("error", reject);
    });
  const accept = { "Accept-Encoding": "gzip" };
  const compressed = await read(accept);
  assert.deepEqual(compressed.body, gzip);
  assert.equal(compressed.headers["content-encoding"], "gzip");
  assert.match(compressed.headers.vary, /Accept-Encoding/i);
  assert.match(compressed.headers["cache-control"], /immutable/);
  const conditional = { ...accept, "If-None-Match": compressed.headers.etag };
  const fresh = await read(conditional);
  assert.equal(fresh.status, 304);
  assert.equal(fresh.body.length, 0);
  const head = await read(accept, "HEAD");
  assert.equal(head.headers.etag, compressed.headers.etag);
  assert.equal(head.body.length, 0);
  const identity = await read({
    ...conditional,
    "Accept-Encoding": "identity",
  });
  assert.equal(identity.status, 200);
  assert.deepEqual(identity.body, plain);
  assert.match(identity.headers.vary, /Accept-Encoding/i);
  assert.equal(
    (await read({ "Accept-Encoding": "gzip;q=0,identity;q=0" })).status,
    406,
  );
  assert.equal((await read(accept, "GET", "/orphan.js")).status, 404);
  unlinkSync(file + ".gz");
  const fallback = await read(accept);
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers["content-encoding"], undefined);
  assert.deepEqual(fallback.body, plain);
  assert.equal(
    (await read({ "Accept-Encoding": "gzip,identity;q=0" })).status,
    406,
  );
});
