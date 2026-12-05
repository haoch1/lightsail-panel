import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createApp } from "../server/app.mjs";
import { AwsGateway } from "../server/aws.mjs";
import { Store } from "../server/store.mjs";

async function fixture(t) {
  const dir = mkdtempSync(join(import.meta.dirname, "lifecycle-http-"));
  const store = new Store(dir);
  const gateway = new AwsGateway(store);
  const app = createApp(store, gateway, { dist: join(dir, "no-dist") });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    if (server.listening) await app.locals.shutdown(server);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  return { app, store, gateway, server, dir, origin };
}

test("a second process that cannot bind its port leaves persisted cloud work untouched", async (t) => {
  const dir = mkdtempSync(join(import.meta.dirname, "bind-http-"));
  const store = new Store(dir);
  const occupied = createServer();
  t.after(async () => {
    await new Promise((done) => occupied.close(done));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const account = store.saveAccount(
    { name: "fixture", region: "us-east-1" },
    {},
  );
  store.saveLaunchNetwork({
    id: "pending",
    accountId: account.id,
    region: "us-east-1",
    action: "start",
    status: "pending",
    deadline: 1,
    instances: [{ name: "test", stage: "observe" }],
  });
  occupied.listen(0, "127.0.0.1");
  await once(occupied, "listening");
  await assert.rejects(
    promisify(execFile)(
      process.execPath,
      [join(import.meta.dirname, "../server/index.mjs")],
      {
        cwd: dir,
        env: {
          ...process.env,
          DATA_DIR: dir,
          HOST: "127.0.0.1",
          PORT: String(occupied.address().port),
        },
        timeout: 5000,
      },
    ),
    (e) => e.code === 1 && /EADDRINUSE/.test(e.stderr),
  );
  assert.equal(store.launchNetwork("pending").status, "pending");
  assert.equal(store.logs().length, 0);
});

test("API parse failures exclude request fragments and respect origin and cache headers", async (t) => {
  const { origin, store } = await fixture(t);
  const malformed = (headers = {}) =>
    fetch(origin + "/api/setup", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: "private-fixture-fragment",
    });
  const response = await malformed();
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.doesNotMatch(await response.text(), /private-fixture-fragment/);
  assert.equal(
    (await malformed({ origin: "https://example.invalid" })).status,
    403,
  );
  const s = store.createSession();
  const auth = (cookie) =>
    fetch(origin + "/api/auth", { headers: { cookie } }).then((r) => r.json());
  assert.equal(
    (await auth("panel_session=" + s.token + "z")).authenticated,
    false,
  );
  assert.equal(
    (await auth("a=b; panel_session=" + s.token + "; c=d")).authenticated,
    true,
  );
  store.renewSession = () => null;
  const expired = await fetch(origin + "/api/session", {
    method: "POST",
    headers: {
      cookie: "panel_session=" + s.token,
      "x-csrf-token": s.csrf,
      "content-type": "application/json",
    },
    body: JSON.stringify({ hours: 1 }),
  });
  assert.equal(expired.status, 401);
});

test("login attempt window resets exactly at expiry", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { origin } = await fixture(t);
  const login = async () => {
    const response = await fetch(origin + "/api/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"password":"fixture"}',
    });
    await response.text();
    return response.status;
  };
  for (let i = 0; i < 10; i++) assert.equal(await login(), 401);
  assert.equal(await login(), 429);
  t.mock.timers.tick(600_000);
  for (let i = 0; i < 10; i++) assert.equal(await login(), 401);
  assert.equal(await login(), 429);
});

test("shutdown waits for an accepted mutation after its HTTP caller disconnects", async (t) => {
  const { app, origin, store, gateway, server, dir } = await fixture(t);
  const account = store.saveAccount(
    { name: "fixture", region: "us-east-1" },
    {},
  );
  const s = store.createSession();
  const entered = Promise.withResolvers(),
    finish = Promise.withResolvers();
  gateway.perform = () => {
    entered.resolve();
    return finish.promise;
  };
  const abort = new AbortController();
  const response = fetch(origin + "/api/instances/action", {
    signal: abort.signal,
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: "panel_session=" + s.token,
      "x-csrf-token": s.csrf,
    },
    body: JSON.stringify({
      accountId: account.id,
      region: "us-east-1",
      id: "example",
      action: "stop",
    }),
  });
  await entered.promise;
  abort.abort();
  await assert.rejects(response, { name: "AbortError" });
  const closing = app.locals.shutdown(server);
  await setImmediate();
  assert.ok(store.db.isOpen);
  finish.resolve({ operations: [{ id: "pending-op" }] });
  await closing;
  assert.equal(store.db.isOpen, false);
  const reopened = new Store(dir);
  try {
    const [job] = reopened.launchNetworks({ pendingOnly: true });
    assert.equal(job.action, "stop");
    assert.deepEqual(job.instances[0].operations, ["pending-op"]);
    assert.equal(reopened.logs()[0].status, "submitted");
  } finally {
    reopened.close();
  }
});
