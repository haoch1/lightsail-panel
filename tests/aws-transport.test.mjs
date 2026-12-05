import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { options } from "../server/aws/transport.mjs";
import { AwsGateway, mapLimit, scrubError } from "../server/aws.mjs";
import { setImmediate } from "node:timers/promises";

test("AWS HTTP requests abort on their deadline instead of only logging a warning", async (t) => {
  const server = createServer(() => {});
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const handler = options(
    {},
    { credentials: { accessKeyId: "QA", secretAccessKey: "QA" } },
    "us-east-1",
  ).requestHandler;
  t.after(() => {
    handler.destroy();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  handler.updateHttpClientConfig("requestTimeout", 40);
  await assert.rejects(
    handler.handle({
      protocol: "http:",
      hostname: "127.0.0.1",
      port: server.address().port,
      path: "/",
      method: "GET",
      headers: {},
    }),
    (error) => error.name === "TimeoutError" && error.code === "ETIMEDOUT",
  );
});

test("idle sweeps preserve in-flight calls and account invalidation only aborts that account", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const ids = new Set(["one", "two"]);
  const gateway = new AwsGateway({ hasAccount: (id) => ids.has(id) });
  t.after(() => gateway.close());
  const account = (id) => ({
    id,
    region: "us-east-1",
    credentials: { accessKeyId: "QA", secretAccessKey: "QA" },
  });
  const connect = (id) => gateway.client(account(id), "lightsail", "us-east-1");
  const one = await connect("one"),
    two = await connect("two");
  const held = Promise.withResolvers();
  let signal;
  one.send = (_command, options) => {
    signal = options.abortSignal;
    return held.promise;
  };
  const active = gateway.send(
    account("one"),
    "lightsail",
    "us-east-1",
    "GetRegions",
  );
  t.mock.timers.tick(11 * 60_000);
  assert.equal(await connect("one"), one);
  const fresh = await connect("two");
  assert.notEqual(fresh, two);
  gateway.invalidate("two");
  assert.equal(signal.aborted, false);
  assert.equal(await connect("one"), one);
  ids.delete("one");
  gateway.invalidate("one");
  assert.equal(signal.aborted, true);
  held.resolve({});
  await active;
  await assert.rejects(connect("one"), { status: 404 });
  gateway.close();
  await assert.rejects(connect("two"), { status: 503 });
});

test("Lightsail power mutations make one transport attempt while reads can retry", async (t) => {
  const calls = new Map();
  const server = createServer((req, res) => {
    const command = req.headers["x-amz-target"].split(".").at(-1);
    calls.set(command, (calls.get(command) || 0) + 1);
    req.resume();
    res.writeHead(500, { "content-type": "application/x-amz-json-1.1" });
    res.end(
      JSON.stringify({ __type: "ServiceException", message: "temporary" }),
    );
  });
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const gateway = new AwsGateway({ hasAccount: () => true });
  t.after(() => {
    gateway.close();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const account = {
    id: "one",
    credentials: { accessKeyId: "QA", secretAccessKey: "QA" },
  };
  gateway.options = (account, region, singleAttempt) => ({
    ...options(gateway, account, region, singleAttempt),
    endpoint: `http://127.0.0.1:${server.address().port}`,
  });
  const send = (command, input) =>
    gateway.send(account, "lightsail", "us-east-1", command, input);
  await assert.rejects(
    send("StartInstance", { instanceName: "vm" }),
    /temporary/,
  );
  await assert.rejects(
    send("StopInstance", { instanceName: "vm" }),
    /temporary/,
  );
  await assert.rejects(
    send("GetInstance", { instanceName: "vm" }),
    /temporary/,
  );
  assert.equal(calls.get("StartInstance"), 1);
  assert.equal(calls.get("StopInstance"), 1);
  assert.equal(calls.get("GetInstance"), 3);
  assert.equal(gateway.clients.size, 2);
  gateway.invalidate(account.id);
  assert.equal(gateway.clients.size, 0);
});

test("concurrent region reads share discovery and a retired response cannot replace fresh data", async () => {
  const gateway = new AwsGateway({});
  const account = { id: "one", region: "us-east-1" };
  const old = Promise.withResolvers();
  let calls = 0;
  gateway.send = async () =>
    ++calls === 1 ? old.promise : { regions: [{ name: "current" }] };
  const first = gateway.regions(account),
    second = gateway.regions(account);
  assert.equal(calls, 1);
  gateway.invalidate("one");
  const fresh = await gateway.regions(account);
  old.resolve({ regions: [{ name: "retired" }] });
  assert.equal((await first)[0].id, "retired");
  assert.deepEqual(await second, await first);
  assert.equal(await gateway.regions(account), fresh);
  assert.equal(fresh[0].id, "current");
  assert.equal(calls, 2);
  gateway.invalidate();
  gateway.send = async () => {
    throw Error("temporary");
  };
  await assert.rejects(gateway.regions(account), /temporary/);
  gateway.send = async () => ({ regions: [] });
  assert.deepEqual(await gateway.regions(account), []);
});

test("account discovery uses four concurrent slots and scans duplicate IDs only once", async () => {
  const gateway = new AwsGateway({
    account: (id) => ({ id, name: id, region: "east" }),
  });
  const held = Promise.withResolvers();
  let active = 0,
    peak = 0;
  gateway.regions = async () => {
    peak = Math.max(peak, ++active);
    await held.promise;
    active--;
    return [{ id: "east" }];
  };
  gateway.instances = async (account) => [account.id];
  const result = gateway.scan(
    ["a", "a", "b", "c", "d", "e"],
    "lightsail",
    "all",
  );
  await setImmediate();
  assert.equal(peak, 4);
  held.resolve();
  assert.deepEqual((await result).items, ["a", "b", "c", "d", "e"]);
  assert.equal((await result).scanned, 5);
});

test("a failed worker drains started requests before returning and stops taking new work", async () => {
  const held = Promise.withResolvers(),
    calls = [];
  let finished = false;
  const work = mapLimit([1, 2, 3], 2, async (item) => {
    calls.push(item);
    if (item === 1) throw Error("first");
    await held.promise;
  });
  const failure = assert.rejects(work, /first/).then(() => {
    finished = true;
  });
  await setImmediate();
  assert.equal(finished, false);
  held.resolve();
  await failure;
  assert.deepEqual(calls, [1, 2]);
});

test("catalog and paginated static IP reads decrypt credentials once per operation", async () => {
  let reads = 0;
  const account = { id: "one", region: "us-east-1" };
  const gateway = new AwsGateway({
    account: () => {
      reads++;
      return account;
    },
  });
  gateway.send = async (_a, _s, _r, command, data) =>
    command === "GetStaticIps" && !data.pageToken
      ? { nextPageToken: "second" }
      : {};
  await gateway.staticIps(account.id, account.region);
  assert.equal(reads, 1);
  await gateway.catalog(account.id, "lightsail", account.region);
  assert.equal(reads, 2);
});

test("diagnostic text redacts quoted credentials and complete private-key blocks", () => {
  const message =
    'denied {"secretAccessKey":"private value","sessionToken":"secret"}\n-----BEGIN OPENSSH PRIVATE KEY-----\nfixture\n-----END OPENSSH PRIVATE KEY----- detail';
  assert.equal(
    scrubError(new Error(message)),
    'denied {"secretAccessKey":[REDACTED],"sessionToken":[REDACTED]}\n[REDACTED] detail',
  );
});

test("operation polling distinguishes a confirmed AWS failure from a read error", async () => {
  const gateway = new AwsGateway({});
  gateway.send = async () => ({
    operation: { status: "Failed", errorDetails: "denied" },
  });
  await assert.rejects(gateway.waitLightsail({}, "us-east-1", [{ id: "op" }]), {
    operationFailed: true,
    message: "denied",
  });
  gateway.send = async () => {
    throw Error("offline");
  };
  await assert.rejects(
    gateway.waitLightsail({}, "us-east-1", [{ id: "op" }]),
    (e) => !e.operationFailed && e.message === "offline",
  );
});
