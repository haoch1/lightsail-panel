import { resourceCache } from "./resource-cache";
import { matchesUpdate, mutationUpdate } from "../../shared/resource-update";
import { ApiError } from "./api-error";
import { bootstrap } from "./bootstrap";
import { entryResources } from "./entry-resources";
export function invalidateAudit() {
  resourceCache.invalidate(
    (key) => key === "/audit" || key.startsWith("/audit?"),
  );
  window.dispatchEvent(new Event("panel:audit-updated"));
}
export function invalidateNotifications(settings = false) {
  resourceCache.invalidate(
    (key) => key === "/notifications" || (settings && key === "/settings"),
  );
  window.dispatchEvent(new Event("panel:notifications-updated"));
}
function changed(path: string, body: unknown) {
  if (path === "/logout") {
    setCsrf("");
    return;
  }
  invalidateAudit();
  if (path === "/settings" || path === "/notifications/test") {
    invalidateNotifications(path === "/settings");
    return;
  }
  if (path === "/audit") {
    resourceCache.invalidate((key) => key === path);
    return;
  }
  if (
    path === "/session" ||
    path === "/traffic-limit" ||
    path.startsWith("/ssh/")
  )
    return;
  const update = mutationUpdate(path, body);
  if (update) {
    resourceCache.invalidate((key) => matchesUpdate(key, update));
    window.dispatchEvent(
      new CustomEvent("panel:resources-updated", { detail: update }),
    );
  } else resourceCache.clear();
  window.dispatchEvent(new Event("panel:mutation"));
}
let csrf = "";
let demo = new URLSearchParams(location.search).get("demo") === "1";
function restoreSession(identity: string) {
  // Store resource metadata only, under a session fingerprint; never persist credentials or key downloads.
  let fingerprint = 0xcbf29ce484222325n;
  for (const char of identity)
    fingerprint = BigInt.asUintN(
      64,
      (fingerprint ^ BigInt(char.charCodeAt(0))) * 0x100000001b3n,
    );
  try {
    resourceCache.restore(
      sessionStorage,
      "panel:resources:v2:" + fingerprint.toString(16),
    );
  } catch {
    resourceCache.clear();
  }
}
if (demo) restoreSession("demo");
export const isDemo = () => demo;
export const setCsrf = (value: string) => {
  if (value !== csrf) {
    if (value) restoreSession(value);
    else resourceCache.clear();
  }
  csrf = value;
};
if (!demo && bootstrap?.authenticated) {
  setCsrf(bootstrap.csrf!);
  resourceCache.seedAll([
    ["/accounts", { items: bootstrap.accounts }],
    ...entryResources(
      bootstrap.resources,
      bootstrap.accounts!,
      -new Date().getTimezoneOffset(),
    ),
    ...(bootstrap.audit
      ? [["/audit?page=0", bootstrap.audit] as [string, unknown]]
      : []),
  ]);
}
export const setDemo = (value: boolean) => {
  if (value !== demo) {
    resourceCache.clear();
    if (value) restoreSession("demo");
  }
  demo = value;
};
export function query(values: Record<string, unknown>) {
  return new URLSearchParams(
    Object.entries(values)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => [k, String(v)]),
  ).toString();
}
export async function api<T = any>(
  path: string,
  body?: unknown,
  method?: string,
  options?: { signal?: AbortSignal },
): Promise<T> {
  const requestMethod = method || (body === undefined ? "GET" : "POST");
  if (options?.signal?.aborted) {
    throw new DOMException("Request aborted", "AbortError");
  }
  if (
    demo &&
    !path.startsWith("/auth") &&
    !path.startsWith("/setup") &&
    !path.startsWith("/login")
  ) {
    const { demoApi } = await import("../demo");
    if (options?.signal?.aborted) {
      throw new DOMException("Request aborted", "AbortError");
    }
    const data = await demoApi(path, body, method);
    if (options?.signal?.aborted) {
      throw new DOMException("Request aborted", "AbortError");
    }
    if (requestMethod !== "GET") changed(path, body);
    return data;
  }
  const timeoutSignal = AbortSignal.timeout(
    path.startsWith("/auth") ? 10000 : 120000,
  );
  const signal = options?.signal
    ? typeof AbortSignal.any === "function"
      ? AbortSignal.any([timeoutSignal, options.signal])
      : options.signal
    : timeoutSignal;
  let result: Response;
  try {
    result = await fetch("/api" + path, {
      method: requestMethod,
      signal,
      credentials: "same-origin",
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(csrf ? { "X-CSRF-Token": csrf } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (options?.signal?.aborted) {
      throw error;
    }
    // The server may have accepted a mutation before the response was lost.
    if (requestMethod !== "GET" && mutationUpdate(path, body))
      changed(path, body);
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new ApiError(
        requestMethod === "GET"
          ? "连接超时，请检查面板服务和浏览器网络后重试。"
          : "请求超时，操作可能已经提交。请先刷新资源状态，再决定是否重试。",
        "connection",
      );
    }
    throw new ApiError(
      requestMethod === "GET"
        ? "无法连接面板服务，请检查网络后点击刷新。"
        : "连接中断，操作可能已经提交。请先刷新资源状态，再决定是否重试。",
      "connection",
    );
  }
  const data = await result
    .json()
    .catch(() => ({ error: "服务器返回了无效响应" }));
  if (!result.ok) {
    if (requestMethod !== "GET") invalidateAudit();
    if (requestMethod !== "GET" && mutationUpdate(path, body))
      changed(path, body);
    if (result.status === 401 && !path.startsWith("/login")) {
      csrf = "";
      resourceCache.clear();
      window.dispatchEvent(new Event("panel:unauthorized"));
    }
    throw new ApiError(
      data.error || `HTTP ${result.status}`,
      "http",
      result.status,
    );
  }
  if (requestMethod !== "GET") changed(path, body);
  return data;
}
