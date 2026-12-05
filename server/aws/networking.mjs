import { randomUUID } from "node:crypto";
import { error, paginate, scrubError } from "./shared.mjs";
import {
  normalizePortRule,
  portRuleCovered,
  portRulePresent,
} from "../../shared/firewall.ts";

export async function rotateIp(gateway, account, service, region, id) {
  if (service !== "lightsail") throw error("此面板仅支持 Lightsail");
  const send = (command, input) =>
    gateway.send(account, service, region, command, input);
  const getIp = async (staticIpName) =>
    (await send("GetStaticIp", { staticIpName })).staticIp;
  const { instance } = await send("GetInstance", { instanceName: id });
  if (instance?.ipAddressType === "ipv6")
    throw error("仅 IPv6 实例不能绑定或更换静态 IPv4 地址");
  const listIps = () =>
    paginate(
      (p) => send("GetStaticIps", p),
      "staticIps",
      "nextPageToken",
      "pageToken",
    );
  const previous = (await listIps()).find((x) => x.attachedTo === id);
  const samePrevious = (ip) =>
    ip?.name === previous.name &&
    (!previous.arn || previous.arn === ip.arn) &&
    (!previous.ipAddress || previous.ipAddress === ip.ipAddress);
  const unused = (ip) => ip?.isAttached === false && !ip.attachedTo;
  const name = `panel-${Date.now()}-${randomUUID().slice(0, 6)}`;
  const allocated = await send("AllocateStaticIp", { staticIpName: name });
  if (!(await gateway.waitLightsail(account, region, allocated.operations)))
    return {
      staticIpName: name,
      notice:
        "新静态 IP 仍在分配，原 IP 未变动；请在 AWS Lightsail 控制台检查。",
    };
  let stage = "detach";
  try {
    if (previous) {
      const staticIp = await getIp(previous.name);
      if (!samePrevious(staticIp) || staticIp.attachedTo !== id)
        throw error("原静态 IP 的关联已变化，请刷新后重试", 409);
      const detachment = await send("DetachStaticIp", {
        staticIpName: previous.name,
      });
      if (
        !(await gateway.waitLightsail(account, region, detachment.operations))
      )
        return {
          staticIpName: name,
          notice:
            "原 IP 的解绑仍在进行，新旧 IP 均保留；请在 AWS Lightsail 控制台检查。",
        };
    }
    stage = "attach";
    const attached = await send("AttachStaticIp", {
      staticIpName: name,
      instanceName: id,
    });
    stage = "confirm";
    if (!(await gateway.waitLightsail(account, region, attached.operations)))
      return {
        staticIpName: name,
        notice:
          "新 IP 的关联仍在进行，旧 IP 尚未释放；请刷新或在 AWS Lightsail 控制台检查。",
      };
  } catch (e) {
    // A transport error can arrive after AWS accepted the mutation. A
    // failed status lookup also says nothing about the attachment itself.
    const status = e.$metadata?.httpStatusCode;
    const rejected =
      stage === "attach" &&
      status >= 400 &&
      status < 500 &&
      status !== 408 &&
      !(e.$metadata?.attempts > 1);
    if (
      stage !== "detach" &&
      !rejected &&
      !(stage === "confirm" && e.operationFailed)
    )
      return {
        staticIpName: name,
        notice:
          "新 IP 的关联结果尚未确认，静态 IP 已保留；请在静态 IP 页面核对。",
      };
    if (previous && stage !== "detach") {
      try {
        const current = await listIps();
        if (
          unused(current.find(samePrevious)) &&
          !current.some((ip) => ip.attachedTo === id)
        )
          await send("AttachStaticIp", {
            staticIpName: previous.name,
            instanceName: id,
          });
      } catch (rollback) {
        gateway.store.audit({
          account: account.name,
          action: "rotate-ip-rollback",
          target: previous.name,
          status: "failed",
          detail: scrubError(rollback),
        });
      }
    }
    try {
      if (unused(await getIp(name)))
        await send("ReleaseStaticIp", {
          staticIpName: name,
        });
    } catch (cleanup) {
      gateway.store.audit({
        account: account.name,
        action: "rotate-ip-cleanup",
        target: name,
        status: "failed",
        detail: scrubError(cleanup),
      });
    }
    throw e;
  }
  let notice = "";
  // Rotation uses a millisecond timestamp and nonce. Launch jobs use their
  // UUID and a 1-based instance index. Users can also name addresses panel-*.
  const generatedName =
    /^panel-(?:\d{13}-[\da-f]{6}|[\da-fA-F]{8}(?:-[\da-fA-F]{4}){3}-[\da-fA-F]{12}-(?:[1-9]|1\d|20))$/;
  if (previous && generatedName.test(previous.name)) {
    try {
      const current = await listIps();
      if (
        current.some((ip) => ip.name === name && ip.attachedTo === id) &&
        unused(current.find(samePrevious))
      )
        await send("ReleaseStaticIp", {
          staticIpName: previous.name,
        });
      else notice = "静态 IP 关联状态已变化，旧 IP 已保留，请核对后手动释放。";
    } catch (e) {
      notice = "旧静态 IP 释放失败，请在 AWS 控制台检查。";
    }
  } else if (previous)
    notice = `原静态 IP ${previous.name} 已保留，请核对后手动释放。`;
  return { staticIpName: name, notice };
}

export async function staticIps(gateway, accountId, region) {
  const account = gateway.store.account(accountId);
  return paginate(
    (p) => gateway.send(account, "lightsail", region, "GetStaticIps", p),
    "staticIps",
    "nextPageToken",
    "pageToken",
  );
}

export async function staticIpOperation(gateway, input) {
  const account = gateway.store.account(input.accountId),
    { region, name, action } = input;
  if (action !== "allocate") {
    const current = (
      await gateway.send(account, "lightsail", region, "GetStaticIp", {
        staticIpName: name,
      })
    ).staticIp;
    if (!current) throw error("静态 IP 不存在", 404);
    if (
      ["attach", "release"].includes(action) &&
      (current.isAttached || current.attachedTo)
    )
      throw error("请先解绑当前静态 IP", 409);
    if (action === "attach") {
      const { instance } = await gateway.send(
        account,
        "lightsail",
        region,
        "GetInstance",
        { instanceName: input.instanceName },
      );
      if (instance?.ipAddressType === "ipv6")
        throw error("仅 IPv6 实例不能绑定静态 IPv4 地址");
      const occupied = (await gateway.staticIps(input.accountId, region)).find(
        (x) => x.attachedTo === input.instanceName,
      );
      if (occupied) throw error("目标实例已有静态 IP，请先解绑原地址", 409);
    }
  }
  const command = {
    allocate: "AllocateStaticIp",
    attach: "AttachStaticIp",
    detach: "DetachStaticIp",
    release: "ReleaseStaticIp",
  }[action];
  const result = await gateway.send(account, "lightsail", region, command, {
    staticIpName: name,
    ...(action === "attach" ? { instanceName: input.instanceName } : {}),
  });
  return {
    operations:
      result.operations || (result.operation ? [result.operation] : []),
    notice: "静态 IP 操作已提交，正在跟踪资源状态",
  };
}

export async function ports(gateway, t) {
  const result = await gateway.send(
    gateway.store.account(t.accountId),
    "lightsail",
    t.region,
    "GetInstancePortStates",
    { instanceName: t.id },
  );
  return {
    items: (result.portStates || [])
      .filter((x) => x.state === "open")
      .map(normalizePortRule),
  };
}

export async function updatePorts(gateway, input) {
  const account = gateway.store.account(input.accountId);
  const portInfo = normalizePortRule(input.portInfo);
  const current = await ports(gateway, input);
  if (
    input.close
      ? !portRulePresent(current.items, portInfo)
      : portRuleCovered(current.items, portInfo)
  )
    return {
      unchanged: true,
      notice: input.close
        ? "该防火墙规则已关闭"
        : "现有防火墙规则已允许此协议、端口及来源，无需重复开放",
    };
  const result = await gateway.send(
    account,
    "lightsail",
    input.region,
    input.close ? "CloseInstancePublicPorts" : "OpenInstancePublicPorts",
    { instanceName: input.id, portInfo },
  );
  return {
    operations:
      result.operations || (result.operation ? [result.operation] : []),
    notice: "端口规则已提交，正在跟踪更新结果",
  };
}
