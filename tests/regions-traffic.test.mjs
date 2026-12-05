import assert from "node:assert/strict";
import test from "node:test";
import { AwsGateway } from "../server/aws.mjs";
import { aggregateTraffic, trafficRange } from "../shared/traffic.mjs";
import {
  loadInstanceScan,
  cachedInstanceScan,
} from "../src/lib/instance-scan.ts";
import { ResourceCache } from "../src/lib/resource-cache.ts";
import { launch as launchInput } from "../server/validation.mjs";

test("new instances use the regional default key and auto-select an actual available zone", async () => {
  const gateway = new AwsGateway({ account: () => ({ id: "account" }) });
  gateway.catalog = async () => ({
    images: [{ id: "debian_13" }],
    types: [{ id: "micro" }],
    zones: ["us-east-1b"],
  });
  const input = {
    accountId: "account",
    service: "lightsail",
    region: "us-east-1",
    imageId: "debian_13",
    instanceType: "micro",
    name: "example",
    count: 1,
    userData: "",
    token: "00000000-0000-4000-8000-000000000000",
  };
  let request;
  gateway.send = async (_a, _s, _r, command, body) => {
    request = { command, body };
    return {};
  };
  await gateway.launch(launchInput.parse(input));
  assert.equal(request.command, "CreateInstances");
  assert.equal(request.body.availabilityZone, "us-east-1b");
  assert.equal(Object.hasOwn(request.body, "keyPairName"), false);
  assert.equal(
    launchInput.safeParse({ ...input, keyName: "custom-key" }).success,
    false,
  );
  await assert.rejects(
    gateway.launch({ ...input, keyName: "custom-key" }),
    /仅支持默认/,
  );
});

test("regional catalogs use the selected endpoint for zones and cache each endpoint separately", async () => {
  const account = { id: "account", region: "ap-southeast-1" };
  const gateway = new AwsGateway({ account: () => account });
  const endpoints = [];
  gateway.send = async (_account, _service, region, command) => {
    if (command !== "GetRegions") return {};
    endpoints.push(region);
    return {
      regions: ["ap-southeast-1", "eu-west-1"].map((id) => ({
        name: id,
        availabilityZones:
          id === region
            ? [
                { zoneName: id + "b", state: "available" },
                { zoneName: id + "a", state: "unavailable" },
              ]
            : [],
      })),
    };
  };
  await gateway.regions(account);
  const catalog = await gateway.catalog(account.id, "lightsail", "eu-west-1");
  assert.deepEqual(catalog.zones, ["eu-west-1b"]);
  await gateway.catalog(account.id, "lightsail", "eu-west-1");
  assert.deepEqual(endpoints, ["ap-southeast-1", "eu-west-1"]);
});

test("today starts at local calendar midnight and excludes previous-day samples", () => {
  const now = new Date("2026-10-08T10:45:00Z");
  const window = trafficRange("today", now, 480);
  assert.equal(window.start.toISOString(), "2026-10-07T16:00:00.000Z");
  assert.equal(window.end.toISOString(), "2026-10-08T10:45:00.000Z");
  const result = aggregateTraffic(
    [
      [
        { timestamp: "2026-10-07T15:00:00Z", sum: 999 },
        { timestamp: "2026-10-07T16:00:00Z", sum: 10 },
        { timestamp: "2026-10-08T10:45:00Z", sum: 999 },
      ],
      [{ timestamp: "2026-10-08T09:00:00Z", sum: 20 }],
    ],
    window,
  );
  assert.deepEqual(result.totals, { inbound: 10, outbound: 20, combined: 30 });
  assert.equal(result.daily[0].date, "2026-10-08");
  assert.equal(result.utcOffsetMinutes, 480);
  assert.equal(
    trafficRange("today", now, -420).start.toISOString(),
    "2026-10-08T07:00:00.000Z",
  );
  const midnight = trafficRange("today", new Date("2026-10-07T16:15:00Z"), 480);
  assert.equal(midnight.end - midnight.start, 15 * 60000);
  const halfHour = trafficRange("today", new Date("2026-10-07T18:35:00Z"), 330);
  assert.equal(halfHour.start.toISOString(), "2026-10-07T18:30:00.000Z");
  assert.equal(halfHour.end - halfHour.start, 5 * 60000);
});

test("daily aggregation groups half-hour timezones across a year boundary and deduplicates Date/string samples", () => {
  const window = {
    start: new Date("2025-12-31T18:00Z"),
    end: new Date("2025-12-31T19:00Z"),
    utcOffsetMinutes: 330,
  };
  const inbound = [
    { timestamp: new Date("2025-12-31T18:30Z"), sum: 2 },
    { timestamp: "2025-12-31T18:30Z", sum: 5 },
    { timestamp: "2025-12-31T18:25Z", sum: 1 },
  ];
  const result = aggregateTraffic(
    [inbound, [{ timestamp: inbound[0].timestamp, sum: 3 }]],
    window,
  );
  assert.deepEqual(result.daily, [
    { date: "2025-12-31", inbound: 1, outbound: null },
    { date: "2026-01-01", inbound: 2, outbound: 3 },
  ]);
  assert.deepEqual(result.samples, { inbound: 2, outbound: 1 });
});

test("monthly AWS metric windows put traffic on the correct local day in quarter-hour timezones", async () => {
  const gateway = new AwsGateway({ account: () => ({ id: "one" }) });
  const bursts = [
    { at: Date.parse("2026-12-20T18:10Z"), bytes: 7 },
    { at: Date.parse("2026-12-20T18:20Z"), bytes: 5 },
  ];
  const requests = [];
  gateway.send = async (_a, _s, _r, _c, input) => {
    const { metricName, startTime, endTime, period } = input;
    if (metricName === "NetworkOut") return {};
    requests.push(input);
    const buckets = new Map();
    for (const burst of bursts) {
      if (burst.at < startTime || burst.at >= endTime) continue;
      const at = Math.floor(burst.at / (period * 1000)) * (period * 1000);
      buckets.set(at, (buckets.get(at) || 0) + burst.bytes);
    }
    return {
      metricData: [...buckets].map(([timestamp, sum]) => ({
        timestamp: new Date(timestamp),
        sum,
      })),
    };
  };
  const result = await gateway.traffic(
    { accountId: "one", region: "us-east-1", id: "test" },
    "month",
    new Date("2026-12-28T20:43Z"),
    345,
  );
  assert.deepEqual(result.daily, [
    { date: "2026-12-20", inbound: 7, outbound: null },
    { date: "2026-12-21", inbound: 5, outbound: null },
  ]);
  assert.deepEqual(result.warnings, []);
  assert.ok(
    requests.every((p) => p.endTime - p.startTime <= 744 * p.period * 1000),
  );
  for (let i = 1; i < requests.length; i++)
    assert.equal(+requests[i].startTime, +requests[i - 1].endTime);
});

test("only opt-in failures on an otherwise working account become unavailable-region notices; page revisits reuse results", async () => {
  const cache = new ResourceCache();
  const scope = {
    accounts: [{ id: "sg", name: "SG", region: "ap-southeast-1" }],
    accountId: "all",
    region: "all",
  };
  let calls = 0,
    broken = false,
    latest;
  const request = async (path) => {
    calls++;
    if (path.startsWith("/regions"))
      return { items: [{ id: "ap-southeast-1" }, { id: "ap-southeast-3" }] };
    const region = new URLSearchParams(path.split("?")[1]).get("region");
    if (broken || region === "ap-southeast-3")
      throw Error("UnrecognizedClientException: token invalid");
    return {
      items: [{ id: "existing", accountId: "sg", region }],
      errors: [],
      scanned: 1,
      at: new Date().toISOString(),
    };
  };
  await loadInstanceScan(cache, scope, request, (scan) => (latest = scan));
  assert.equal(latest.errors.length, 0);
  assert.equal(latest.unavailable.length, 1);
  assert.equal(latest.items.length, 1);
  const count = calls;
  for (let i = 0; i < 3; i++)
    await loadInstanceScan(cache, scope, request, () => {});
  assert.equal(calls, count);
  const specific = cachedInstanceScan(cache, {
    ...scope,
    region: "ap-southeast-3",
  });
  assert.equal(specific.errors.length, 1);
  broken = true;
  await loadInstanceScan(
    cache,
    scope,
    request,
    (scan) => (latest = scan),
    true,
  );
  assert.equal(latest.unavailable.length, 0);
  assert.equal(latest.errors.length, 2);
});
