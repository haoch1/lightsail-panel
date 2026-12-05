/** Notifications contain no resource data; clients re-read authenticated local endpoints. */
export function registerEvents(app, { store }) {
  const clients = new Set();
  let draining = false;
  app.get("/api/events", (req, res) => {
    if (draining) return res.sendStatus(503);
    if (req.headers["sec-fetch-site"] === "cross-site")
      return res.status(403).json({ error: "事件连接必须来自面板页面" });
    res.set({ "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
    if (req.method === "HEAD") return res.end();
    let closed = false;
    let expiry;
    function session() {
      try {
        return store.sessionByHash(req.panelSession.hash);
      } catch {
        return null;
      }
    }
    const scheduleExpiry = (expiresAt) => {
      clearTimeout(expiry);
      expiry = setTimeout(
        () => {
          const active = session();
          if (!active) close();
          else scheduleExpiry(active.expires);
        },
        Math.min(2147483647, Math.max(0, expiresAt - Date.now())),
      );
      expiry.unref();
    };
    function write(type) {
      try {
        // EventSource reconnects and re-reads state. Drop a stalled socket
        // instead of keeping an unsendable response open during shutdown.
        if (!res.write(`data: ${type}\n\n`)) abort();
      } catch {
        abort();
      }
    }
    const notify = (type) => {
      if (closed || res.destroyed || res.writableEnded || !session())
        return close();
      write(type);
    };
    const heartbeat = setInterval(() => notify("heartbeat"), 15000);
    heartbeat.unref();
    scheduleExpiry(req.panelSession.expires);
    function cleanup() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(expiry);
      store.onEvent.delete(notify);
      clients.delete(close);
    }
    function close() {
      cleanup();
      if (!res.writableEnded && !res.destroyed) res.end();
    }
    function abort() {
      cleanup();
      if (!res.destroyed) res.destroy();
    }
    store.onEvent.add(notify);
    clients.add(close);
    res.once("error", abort);
    res.once("close", () => {
      res.off("error", abort);
      cleanup();
    });
    write("ready");
  });
  const drain = () => {
    draining = true;
    store.onClose.delete(drain);
    for (const close of clients) close();
  };
  store.onClose.add(drain);
  return drain;
}
