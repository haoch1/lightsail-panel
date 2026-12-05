import express from "express";
import helmet from "helmet";
import { compressedAssets } from "./compressed-assets.mjs";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import packageInfo from "../package.json" with { type: "json" };
import { scrubError } from "./aws.mjs";
import { registerAccounts } from "./http/accounts.mjs";
import { registerAudit } from "./http/audit.mjs";
import { registerEvents } from "./http/events.mjs";
import { routeContext } from "./http/context.mjs";
import { registerInstances } from "./http/instances.mjs";
import { registerMonitoring } from "./http/monitoring.mjs";
import { registerNetworking } from "./http/networking.mjs";
import { registerSsh } from "./http/ssh.mjs";
import { registerSettings } from "./http/settings.mjs";
import { Notifications } from "./notifications.mjs";
import { SshSessions } from "./ssh/sessions.mjs";
import { ResourceSnapshots } from "./resource-snapshots.mjs";
import { LaunchNetworkQueue } from "./launch-network.mjs";
import { TrafficGuard } from "./traffic-guard.mjs";
import { sessionHours } from "./validation.mjs";
import { matchesUpdate, mutationUpdate } from "../shared/resource-update.ts";

export function createApp(
  store,
  gateway,
  {
    publicOrigin = process.env.PUBLIC_ORIGIN || "",
    dist = resolve("dist"),
    sshOpener,
    collectResources = false,
    deferWorkers = false,
    notificationSender,
  } = {},
) {
  const app = express();
  const reads = new ResourceSnapshots(store, gateway);
  app.locals.snapshots = reads;
  const notifications = new Notifications(store, { send: notificationSender });
  app.locals.notifications = notifications;
  const ssh = new SshSessions(store, gateway, {
    publicOrigin,
    opener: sshOpener,
  });
  app.locals.ssh = ssh;
  app.disable("x-powered-by");
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", "data:"],
          connectSrc: [
            "'self'",
            (req) =>
              (publicOrigin || `${req.protocol}://${req.headers.host}`).replace(
                /^http/,
                "ws",
              ),
          ],
          fontSrc: ["'self'", "data:"],
          upgradeInsecureRequests: publicOrigin.startsWith("https:")
            ? []
            : null,
        },
      },
      strictTransportSecurity: publicOrigin.startsWith("https:")
        ? undefined
        : false,
    }),
  );
  app.use("/api", (_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use("/api", (req, res, next) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const origin = req.headers.origin;
      const expected = publicOrigin || `${req.protocol}://${req.headers.host}`;
      if (
        (origin && origin !== expected) ||
        req.headers["sec-fetch-site"] === "cross-site"
      )
        return res.status(403).json({ error: "请求来源不被允许" });
    }
    next();
  });
  app.use("/api", express.json({ limit: "128kb" }));
  function token(req) {
    return /(?:^|;\s*)panel_session=([a-f0-9]{64})(?:;|$)/.exec(
      req.headers.cookie || "",
    )?.[1];
  }
  function cookie(res, value, expires) {
    res.cookie("panel_session", value, {
      httpOnly: true,
      sameSite: "strict",
      secure: publicOrigin.startsWith("https:"),
      path: "/",
      maxAge: Math.max(0, expires - Date.now()),
    });
  }
  const attempts = new Map();
  function limit(req, res, next) {
    const key = req.socket.remoteAddress;
    const now = Date.now();
    // Entries are inserted in expiry order. Each expired address is visited once.
    for (const [address, attempt] of attempts) {
      if (attempt.until > now) break;
      attempts.delete(address);
    }
    const a = attempts.get(key);
    if (a && a.count >= 10)
      return res.status(429).json({ error: "尝试次数过多，请 10 分钟后重试" });
    if (!a) attempts.set(key, { until: now + 600000, count: 1 });
    else a.count++;
    next();
  }
  app.get("/api/health", (_req, res) =>
    res.json({ ok: true, version: packageInfo.version, service: "lightsail" }),
  );
  app.get("/api/auth", (req, res) => {
    const s = store.session(token(req));
    res.json({
      initialized: !!store.config("admin"),
      authenticated: !!s,
      csrf: s?.csrf,
      expires: s?.expires,
    });
  });
  const password = z.object({
    password: z.string().min(12, "管理员密码至少 12 位").max(200),
    sessionHours: sessionHours.default(720),
  });
  app.post("/api/setup", limit, (req, res) => {
    if (store.config("admin"))
      return res.status(409).json({ error: "面板已经初始化" });
    const data = password.parse(req.body);
    store.setPassword(data.password);
    const s = store.createSession(data.sessionHours);
    cookie(res, s.token, s.expires);
    store.audit({ action: "setup", status: "success" });
    res.json({ csrf: s.csrf, expires: s.expires });
  });
  app.post("/api/login", limit, (req, res) => {
    const data = z
      .object({
        password: z.string().min(1).max(200),
        sessionHours: sessionHours.default(720),
      })
      .parse(req.body);
    if (!store.verifyPassword(data.password))
      return res.status(401).json({ error: "密码不正确" });
    attempts.delete(req.socket.remoteAddress);
    const s = store.createSession(data.sessionHours);
    cookie(res, s.token, s.expires);
    res.json({ csrf: s.csrf, expires: s.expires });
  });
  app.use("/api", (req, res, next) => {
    const s = store.session(token(req));
    if (!s) return res.status(401).json({ error: "请先登录面板" });
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      req.headers["x-csrf-token"] !== s.csrf
    )
      return res.status(403).json({ error: "会话校验失败，请刷新页面" });
    req.panelSession = s;
    next();
  });
  app.post("/api/logout", (req, res) => {
    ssh.revoke(req.panelSession.hash);
    store.deleteSession(token(req));
    res.clearCookie("panel_session", { path: "/" });
    res.json({ ok: true });
  });

  app.post("/api/session", (req, res) => {
    const { hours } = z
      .object({ hours: sessionHours })
      .strict()
      .parse(req.body);
    const value = token(req);
    const s = store.renewSession(value, hours);
    if (!s) return res.status(401).json({ error: "请先登录面板" });
    cookie(res, value, s.expires);
    res.json(s);
  });

  const writes = new Set();
  function track(promise) {
    writes.add(promise);
    const remove = () => writes.delete(promise);
    promise.then(remove, remove);
    return promise;
  }
  const context = routeContext(store);
  const services = {
    ...context,
    track,
    audited: (...args) => track(context.audited(...args)),
    store,
    gateway,
    notifications,
    ssh,
    read: reads.read.bind(reads),
    accountsChanged: (id) => reads.accountsChanged(id),
    invalidateMutation(path, body) {
      const update = mutationUpdate(path, body);
      if (update) reads.invalidate((key) => matchesUpdate(key, update));
    },
  };
  let trafficGuard;
  const launchNetwork = new LaunchNetworkQueue(store, gateway, (job) => {
    trafficGuard?.resourceUpdated(job);
    reads.invalidate((path) =>
      matchesUpdate(path, {
        ...job,
        resources: job.resources || ["instances", "static-ips", "ports"],
      }),
    );
  });
  services.launchNetwork = launchNetwork;
  registerAccounts(app, services);
  registerSsh(app, services);
  trafficGuard = new TrafficGuard(
    store,
    gateway,
    (target, _result, _auditId, _auditDetail, phase) => {
      // TrafficGuard owns its durable lifecycle and verifies the bound ARN and
      // expected instance state. Do not hand its audit to a second observer.
      reads.invalidate((path) =>
        matchesUpdate(path, { ...target, resources: ["instances", "traffic"] }),
      );
      const scope = new URLSearchParams({
        accountId: target.accountId,
        region: target.region,
        service: target.service,
      });
      // The guard rule itself is a local read rather than a durable snapshot.
      store.emit(
        "snapshot:" +
          encodeURIComponent(
            `/traffic-limit?${scope}&id=${encodeURIComponent(target.id)}`,
          ),
      );
      if (phase === "confirmed")
        store.emit("snapshot:" + encodeURIComponent(`/instances?${scope}`));
    },
  );
  services.trafficGuard = trafficGuard;
  registerInstances(app, services);
  registerMonitoring(app, services);
  registerNetworking(app, services);
  registerAudit(app, services);
  app.locals.closeEvents = registerEvents(app, services);
  app.locals.shutdown = async (server) => {
    const httpClosed = new Promise((done) => server.close(done));
    app.locals.closeEvents();
    const drains = await Promise.allSettled([
      httpClosed,
      ssh.close(),
      launchNetwork.drain(),
      trafficGuard.drain(),
      notifications.drain(),
    ]);
    try {
      // A disconnected HTTP client can still have an accepted AWS mutation in flight.
      await Promise.allSettled(writes);
      const failure = drains.find((result) => result.status === "rejected");
      if (failure) throw failure.reason;
    } finally {
      try {
        reads.stop();
        launchNetwork.stop();
        trafficGuard.stop();
        notifications.stop();
        gateway.close();
      } finally {
        store.close();
      }
    }
  };
  registerSettings(app, services);
  app.locals.startWorkers = () => {
    launchNetwork.start();
    trafficGuard.start();
    notifications.start();
    if (collectResources) reads.start();
  };
  if (!deferWorkers) app.locals.startWorkers();
  app.use("/api", (_req, res) => res.status(404).json({ error: "接口不存在" }));
  if (existsSync(dist)) {
    const template = readFileSync(resolve(dist, "index.html"), "utf8");
    function entry(req, res) {
      const session = store.session(token(req));
      // Only verified sessions receive account metadata; credentials never enter HTML.
      const bootstrap = {
        initialized: !!store.config("admin"),
        authenticated: !!session,
        ...(session && {
          csrf: session.csrf,
          expires: session.expires,
          accounts: store.accounts(),
          resources: reads.initial(req.path),
          ...(req.path === "/audit" && { audit: store.logPage(0) }),
        }),
      };
      const json = JSON.stringify(bootstrap).replace(/</g, "\\u003c");
      res
        .set("Cache-Control", "no-store")
        .type("html")
        .send(
          template.replace(
            "<!--panel-bootstrap-->",
            () =>
              `<script id="panel-bootstrap" type="application/json">${json}</script>`,
          ),
        );
    }
    app.get("/index.html", entry);
    app.use(
      "/assets",
      compressedAssets(resolve(dist, "assets")),
      express.static(resolve(dist, "assets"), {
        maxAge: "1y",
        immutable: true,
      }),
      (_req, res) =>
        res
          .status(404)
          .set("Cache-Control", "no-store")
          .type("text/plain")
          .send("页面资源已更新，请重新加载面板。"),
    );
    app.use(
      express.static(dist, {
        index: false,
        setHeaders: (res, file) =>
          res.setHeader(
            "Cache-Control",
            file.endsWith(".html") ? "no-store" : "no-cache",
          ),
      }),
    );
    app.get("/{*path}", entry);
  }
  app.use((e, _req, res, next) => {
    if (res.headersSent) return next(e);
    if (e.type === "entity.parse.failed")
      return res
        .status(400)
        .json({ error: "请求 JSON 格式无效", code: "SyntaxError" });
    if (e instanceof z.ZodError)
      return res
        .status(400)
        .json({ error: e.issues.map((x) => x.message).join("；") });
    const status =
      e.status ||
      ([401, 403, 404, 429].includes(e.$metadata?.httpStatusCode)
        ? e.$metadata.httpStatusCode
        : 502);
    res.status(status).json({
      error: scrubError(e),
      code: e.name || "Error",
      requestId: e.$metadata?.requestId,
    });
  });
  return app;
}
