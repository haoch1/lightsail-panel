import * as V from "../validation.mjs";
export function registerNetworking(
  app,
  {
    gateway,
    context,
    audited,
    read,
    launchNetwork,
    invalidateMutation = () => {},
  },
) {
  app.get("/api/static-ips", async (req, res) => {
    const q = context(req);
    res.json(
      await read(req, async () => ({
        items: await gateway.staticIps(q.accountId, q.region),
        at: new Date().toISOString(),
      })),
    );
  });

  app.post("/api/static-ips", async (req, res) => {
    const v = V.staticIp.parse(req.body);
    if (v.action === "release" && v.confirm !== v.name)
      return res.status(400).json({ error: "请输入静态 IP 名称确认释放" });
    const result = await audited(
      "static-ip-" + v.action,
      v.name,
      v.accountId,
      (auditId) =>
        launchNetwork.run(
          v,
          "static-ips",
          () => gateway.staticIpOperation(v),
          auditId,
        ),
    );
    invalidateMutation("/static-ips", v);
    res.json(result);
  });

  app.get("/api/ports", async (req, res) => {
    const target = V.target.parse(req.query);
    res.json(await read(req, () => gateway.ports(target)));
  });

  app.post("/api/ports", async (req, res) => {
    const v = V.publicPorts.parse(req.body);
    const result = await audited(
      v.close ? "close-port" : "open-port",
      v.id,
      v.accountId,
      (auditId) =>
        launchNetwork.run(
          { ...v, action: v.close ? "close-port" : "open-port" },
          "ports",
          () => gateway.updatePorts(v),
          auditId,
        ),
    );
    invalidateMutation("/ports", v);
    res.json(result);
  });
}
