import { z } from "zod";
import * as V from "../validation.mjs";
import { launchFingerprint } from "../launch-network.mjs";
export function registerInstances(
  app,
  {
    store,
    gateway,
    context,
    audited,
    launchRequests,
    launchNetwork,
    trafficGuard,
    read,
    invalidateMutation = () => {},
  },
) {
  app.get("/api/regions", async (req, res) => {
    const id = z.string().min(1).parse(req.query.accountId);
    const service = V.service.parse(req.query.service || "lightsail");
    res.json(
      await read(req, async () => ({
        items: await gateway.regions(store.account(id), service),
      })),
    );
  });

  app.get("/api/instances", async (req, res) => {
    const q = z
      .object({
        accountId: z.string().min(1),
        region: V.region.or(z.literal("all")),
        service: V.service,
      })
      .parse(req.query);
    const ids =
      q.accountId === "all" ? store.accounts().map((a) => a.id) : [q.accountId];
    const result = await read(req, () =>
      gateway.scan(ids, q.service, q.region),
    );
    // Snapshot invalidation after a confirmed guard action may briefly serve
    // the previous transitional state. Never turn stale observations into jobs.
    if (result.snapshotStale) return res.json(result);
    for (const item of result.items)
      if (
        [
          "pending",
          "starting",
          "stopping",
          "rebooting",
          "shutting-down",
        ].includes(item.state)
      ) {
        // Automatic traffic mutations have their own durable observation/audit;
        // a passive inventory read must not create a competing lifecycle job.
        const rule = trafficGuard?.get({
          accountId: item.accountId,
          region: item.region,
          id: item.id,
        });
        if (rule?.pendingStop || rule?.pendingStart) continue;
        launchNetwork.watch({
          accountId: item.accountId,
          region: item.region,
          id: item.id,
          passive: true,
          retry: req.query.refresh === "1",
          action:
            item.state === "stopping"
              ? "stop"
              : item.state === "shutting-down"
                ? "terminate"
                : "start",
        });
      }
    res.json(result);
  });

  app.post("/api/instances/action", async (req, res) => {
    const v = V.action.parse(req.body);
    if (v.action === "terminate" && v.confirm !== v.id)
      return res.status(400).json({ error: "请输入实例 ID 确认终止" });
    const result = await audited(v.action, v.id, v.accountId, (auditId) =>
      launchNetwork.run(
        v,
        "instances",
        () => {
          // A manual power action takes ownership away from automatic recovery
          // before the AWS request, including an ambiguous response or restart.
          if (["start", "stop", "reboot", "terminate"].includes(v.action))
            trafficGuard?.manualIntervention(v);
          return gateway.perform(v);
        },
        auditId,
      ),
    );
    invalidateMutation("/instances/action", v);
    res.json(result);
  });

  app.get("/api/catalog", async (req, res) => {
    const q = { ...context(req), service: V.service.parse(req.query.service) };
    res.json(
      await read(req, () => gateway.catalog(q.accountId, q.service, q.region)),
    );
  });

  app.get("/api/bundles", async (req, res) => {
    const q = { ...context(req), service: V.service.parse(req.query.service) };
    res.json(
      await read(req, () => gateway.bundles(q.accountId, q.service, q.region)),
    );
  });

  app.get("/api/launch/network", (_req, res) =>
    res.json({ items: launchNetwork.recent() }),
  );

  app.post("/api/launch", async (req, res) => {
    const v = V.launch.parse(req.body);
    const fingerprint = launchFingerprint(v);
    const saved = store.launchNetwork(v.token);
    if (saved) {
      if (saved.accountId !== v.accountId || saved.fingerprint !== fingerprint)
        return res
          .status(409)
          .json({ error: "幂等令牌已用于其他创建参数，请重新打开创建页面" });
      return res.json({
        networkJob: launchNetwork.view(saved),
        notice: "创建请求已提交，请查看网络配置进度",
      });
    }
    const existing = launchRequests.get(v.token);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        return res
          .status(409)
          .json({ error: "幂等令牌已用于其他创建参数，请重新打开创建页面" });
      return res.json(await existing.promise);
    }
    const promise = audited("launch", v.name, v.accountId, async (auditId) => {
      const result = await gateway.launch(v);
      const networkJob = launchNetwork.enqueue(v, result, auditId);
      invalidateMutation("/launch", v);
      return {
        ...result,
        networkJob,
        notice: "创建请求已提交，实例就绪后将自动配置网络",
      };
    });
    launchRequests.set(v.token, { fingerprint, promise });
    try {
      res.json(await promise);
    } finally {
      launchRequests.delete(v.token);
    }
  });
}
