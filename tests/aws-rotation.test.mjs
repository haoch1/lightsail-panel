import assert from "node:assert/strict";
import test from "node:test";
import { rotateIp } from "../server/aws/networking.mjs";

const old = "panel-1796457600000-a1b2c3";
function fixture({ onAllocate, onAttach, onConfirm, previousName = old } = {}) {
  const ips = new Map([
    [
      previousName,
      {
        name: previousName,
        arn: "original",
        isAttached: true,
        attachedTo: "vm",
      },
    ],
  ]);
  const writes = [];
  let fresh;
  const gateway = {
    store: { audit() {} },
    async send(_account, _service, _region, command, input) {
      if (command === "GetInstance")
        return { instance: { ipAddressType: "ipv4" } };
      if (command === "GetStaticIps")
        return { staticIps: structuredClone([...ips.values()]) };
      const name = input.staticIpName;
      if (command === "GetStaticIp")
        return { staticIp: structuredClone(ips.get(name)) };
      writes.push([command, name]);
      if (command === "AllocateStaticIp") {
        fresh = name;
        ips.set(name, { name, arn: "new", isAttached: false });
        onAllocate?.(ips);
      } else if (command === "DetachStaticIp") {
        Object.assign(ips.get(name), {
          attachedTo: undefined,
          isAttached: false,
        });
      } else if (command === "AttachStaticIp") {
        if (name === fresh) onAttach?.(ips, name);
        Object.assign(ips.get(name), {
          attachedTo: input.instanceName,
          isAttached: true,
        });
      } else if (command === "ReleaseStaticIp") ips.delete(name);
      else assert.fail(command);
      return { operations: [{ id: command }] };
    },
    async waitLightsail(_account, _region, operations) {
      if (operations[0].id === "AttachStaticIp") onConfirm?.(ips, fresh);
      return true;
    },
  };
  return {
    ips,
    writes,
    rotate: () =>
      rotateIp(gateway, { name: "test" }, "lightsail", "us-east-1", "vm"),
  };
}

test("an ambiguous attachment submission or failed status read preserves both addresses", async () => {
  for (const options of [
    {
      onAttach: () => {
        throw Error("connection lost");
      },
    },
    {
      onConfirm: () => {
        throw Object.assign(Error("lookup denied"), {
          $metadata: { httpStatusCode: 403 },
        });
      },
    },
    {
      onAttach: () => {
        throw Object.assign(Error("retry rejected"), {
          $metadata: { httpStatusCode: 400, attempts: 2 },
        });
      },
    },
  ]) {
    const { ips, rotate, writes } = fixture(options);
    const result = await rotate();
    assert.match(result.notice, /尚未确认/);
    assert.equal(ips.size, 2);
    assert.ok(ips.has(result.staticIpName));
    assert.deepEqual(
      writes.map(([command]) => command),
      ["AllocateStaticIp", "DetachStaticIp", "AttachStaticIp"],
    );
  }
});

test("a completed rotation releases only its original unused address", async () => {
  const healthy = fixture();
  const { staticIpName } = await healthy.rotate();
  assert.deepEqual([...healthy.ips.keys()], [staticIpName]);
  for (const onConfirm of [
    (ips) =>
      Object.assign(ips.get(old), {
        isAttached: true,
        attachedTo: "another-vm",
      }),
    (ips) => Object.assign(ips.get(old), { arn: "replacement" }),
    (ips, name) =>
      Object.assign(ips.get(name), {
        isAttached: false,
        attachedTo: undefined,
      }),
  ]) {
    const { ips, rotate } = fixture({ onConfirm });
    assert.match((await rotate()).notice, /旧 IP 已保留/);
    assert.equal(ips.size, 2);
  }
});

test("rotation recognizes launch-generated addresses and preserves user-selected panel names", async () => {
  const launchName = "panel-a32f878a-12e6-41f5-a6a0-8c0121a7225a-20";
  const generated = fixture({ previousName: launchName });
  await generated.rotate();
  assert.equal(generated.ips.has(launchName), false);
  const manual = fixture({ previousName: "panel-prod" });
  assert.match((await manual.rotate()).notice, /panel-prod 已保留/);
  assert.ok(manual.ips.has("panel-prod"));
  assert.ok(!manual.writes.some(([command]) => command === "ReleaseStaticIp"));
});

test("a terminal failed operation restores the free original address and recovers the unused allocation", async () => {
  const { ips, rotate, writes } = fixture({
    onConfirm(records, name) {
      Object.assign(records.get(name), {
        isAttached: false,
        attachedTo: undefined,
      });
      throw Object.assign(Error("operation failed"), { operationFailed: true });
    },
  });
  await assert.rejects(rotate(), /operation failed/);
  assert.equal(ips.get(old).attachedTo, "vm");
  assert.equal(ips.size, 1);
  assert.deepEqual(
    writes.slice(-2).map(([command]) => command),
    ["AttachStaticIp", "ReleaseStaticIp"],
  );
});

test("a confirmed failed attachment never rolls back or cleans up someone else's current binding", async () => {
  const { ips, rotate, writes } = fixture({
    onAttach(records, name) {
      Object.assign(records.get(old), {
        isAttached: true,
        attachedTo: "another-vm",
      });
      Object.assign(records.get(name), {
        isAttached: true,
        attachedTo: "elsewhere",
      });
      throw Object.assign(Error("rejected"), {
        $metadata: { httpStatusCode: 400 },
      });
    },
  });
  await assert.rejects(rotate(), /rejected/);
  assert.deepEqual(
    writes.map(([command]) => command),
    ["AllocateStaticIp", "DetachStaticIp", "AttachStaticIp"],
  );
  assert.equal(ips.get(old).attachedTo, "another-vm");
  assert.equal(ips.size, 2);
});

test("a changed binding during allocation is left alone and the unused allocation is recovered", async () => {
  const { ips, rotate, writes } = fixture({
    onAllocate(records) {
      records.get(old).attachedTo = "another-vm";
    },
  });
  await assert.rejects(rotate(), (error) => error.status === 409);
  assert.deepEqual(
    writes.map(([command]) => command),
    ["AllocateStaticIp", "ReleaseStaticIp"],
  );
  assert.deepEqual([...ips.keys()], [old]);
});
