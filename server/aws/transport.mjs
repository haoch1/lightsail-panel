import { NodeHttpHandler } from "@smithy/node-http-handler";
import { randomUUID } from "node:crypto";
import { clientNames, modules } from "./sdk.mjs";
import { error } from "./shared.mjs";

export function options(gateway, account, region, singleAttempt = false) {
  const { credentials: c } = account;
  const options = { region, maxAttempts: singleAttempt ? 1 : 3 };
  options.credentials = {
    accessKeyId: c.accessKeyId,
    secretAccessKey: c.secretAccessKey,
  };
  options.requestHandler = new NodeHttpHandler({
    connectionTimeout: 5000,
    requestTimeout: 25000,
    throwOnRequestTimeout: true,
  });
  return options;
}

function connection(gateway, account, service, region, singleAttempt = false) {
  if (gateway.closed) throw error("面板已停止", 503);
  if (!Object.hasOwn(modules, service))
    throw error("此面板仅支持 Lightsail", 400);
  const now = Date.now();
  if (!gateway.nextClientSweep || now >= gateway.nextClientSweep) {
    gateway.nextClientSweep = now + 60_000;
    for (const [key, entry] of gateway.clients) {
      if (!entry.active && entry.expires <= now) {
        gateway.clients.delete(key);
        entry.client.destroy();
      }
    }
  }
  // StartInstance/StopInstance have no idempotency token. A transport failure
  // can occur after AWS has accepted the request; SDK retries would replay it
  // before the traffic guard could recover by observing the live instance.
  const key = `${account.id}:${service}:${region}${singleAttempt ? ":once" : ""}`;
  const cached = gateway.clients.get(key);
  if (cached) {
    cached.expires = now + 10 * 60_000;
    return cached;
  }
  // Long-running paginators can outlive the account that started them.
  if (service === "lightsail" && !gateway.store.hasAccount(account.id))
    throw error("AWS 账户不存在", 404);
  const options = gateway.options(account, region, singleAttempt);
  const client = new modules[service][clientNames[service]](options);
  const entry = {
    accountId: account.id,
    client,
    active: 0,
    expires: now + 10 * 60_000,
    abort: new AbortController(),
  };
  gateway.clients.set(key, entry);
  return entry;
}

export async function client(gateway, account, service, region) {
  return connection(gateway, account, service, region).client;
}

export async function send(
  gateway,
  account,
  service,
  region,
  command,
  input = {},
) {
  const entry = connection(
    gateway,
    account,
    service,
    region,
    service === "lightsail" &&
      ["StartInstance", "StopInstance"].includes(command),
  );
  entry.active++;
  try {
    return await entry.client.send(
      new modules[service][command + "Command"](input),
      {
        abortSignal: entry.abort.signal,
      },
    );
  } finally {
    entry.active--;
  }
}

export async function identity(gateway, credentials, region) {
  const account = { id: randomUUID(), credentials, region };
  try {
    const r = await gateway.send(account, "sts", region, "GetCallerIdentity");
    return { awsAccountId: r.Account, arn: r.Arn };
  } finally {
    gateway.invalidate(account.id);
  }
}
