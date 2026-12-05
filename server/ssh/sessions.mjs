import { randomBytes } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { scrubError } from "../aws/shared.mjs";
import { openSsh } from "./openssh.mjs";

const size = {
  cols: z.number().int().min(2).max(500),
  rows: z.number().int().min(1).max(300),
};
const message = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("connect"),
      ticket: z.string().regex(/^[a-f0-9]{64}$/),
      ...size,
    })
    .strict(),
  z.object({ type: z.literal("input"), data: z.string().max(32768) }).strict(),
  z.object({ type: z.literal("resize"), ...size }).strict(),
]);
const cookieToken = (req) =>
  /(?:^|;\s*)panel_session=([a-f0-9]{64})(?:;|$)/.exec(
    req.headers.cookie || "",
  )?.[1];
function rejectUpgrade(socket, status) {
  socket.once("error", () => socket.destroy());
  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    () => socket.destroy(),
  );
}

export class SshSessions {
  tickets = new Map();
  connections = new Set();
  pending = new Set();
  constructor(store, gateway, { publicOrigin = "", opener = openSsh } = {}) {
    this.store = store;
    this.gateway = gateway;
    this.publicOrigin = publicOrigin;
    this.opener = opener;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 65536,
      perMessageDeflate: false,
      closeTimeout: 1000,
    });
    this.wss.on("connection", (ws, _req, session) =>
      this.connection(ws, session),
    );
    this.timer = setInterval(() => this.sweep(), 15000);
    this.timer.unref();
    this.stop = () => this.close();
    store.onClose.add(this.stop);
  }
  track(promise) {
    this.pending.add(promise);
    const forget = () => this.pending.delete(promise);
    promise.then(forget, forget);
    return promise;
  }
  issue(target, session) {
    if (this.closed)
      throw Object.assign(new Error("SSH 服务正在关闭"), { status: 503 });
    for (const [key, t] of this.tickets)
      if (t.until <= Date.now() || !this.store.sessionByHash(t.hash))
        this.tickets.delete(key);
    this.ensureAccount(target.accountId);
    const count = [...this.tickets.values(), ...this.connections].filter(
      (c) => c.hash === session.hash,
    ).length;
    if (count >= 4 || this.tickets.size + this.connections.size >= 16)
      throw Object.assign(
        new Error("SSH 连接数量已达上限，请关闭已有终端后重试"),
        { status: 429 },
      );
    const ticket = randomBytes(32).toString("hex");
    this.tickets.set(ticket, {
      target,
      hash: session.hash,
      until: Date.now() + 45000,
    });
    return { ticket };
  }
  cancel(ticket, hash) {
    if (this.tickets.get(ticket)?.hash === hash) this.tickets.delete(ticket);
  }
  ensureAccount(id) {
    if (!this.store.hasAccount(id))
      throw Object.assign(new Error("AWS 账户不存在"), { status: 404 });
  }
  attach(server) {
    server.on("upgrade", (req, socket, head) => {
      if (this.closed) {
        rejectUpgrade(socket, "503 Service Unavailable");
        return;
      }
      const expected = this.publicOrigin || `http://${req.headers.host}`;
      const session =
        req.url === "/api/ssh/terminal" &&
        req.headers.origin === expected &&
        this.store.session(cookieToken(req));
      if (!session) {
        rejectUpgrade(socket, "403 Forbidden");
        return;
      }
      const count = [...this.connections].filter(
        (c) => c.hash === session.hash,
      ).length;
      if (count >= 4 || this.connections.size >= 16) {
        rejectUpgrade(socket, "429 Too Many Requests");
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) =>
        this.wss.emit("connection", ws, req, session),
      );
    });
    server.on("close", () => this.close());
  }
  connection(ws, session) {
    const state = {
      ws,
      hash: session.hash,
      target: null,
      alive: true,
      opened: null,
      ended: false,
      authenticated: false,
    };
    this.connections.add(state);
    const updateAudit = (status, detail) => {
      try {
        this.store.updateAudit(state.auditId, { status, detail });
      } catch {
        console.error("SSH 审计记录更新失败");
      }
    };
    const send = (data) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(JSON.stringify(data), (error) => {
          if (error) end();
        });
      } catch {
        end();
      }
    };
    const releasePty = () => {
      const opened = state.opened;
      if (!opened) return;
      state.opened = null;
      state.dataListener?.dispose();
      state.exitListener?.dispose();
      try {
        if (!state.exited) opened.terminal.kill();
      } catch {
        /* already exited */
      }
      this.track(
        Promise.resolve()
          .then(() => opened.cleanup())
          .catch(() => {
            console.error("SSH 临时凭证清理失败");
          }),
      );
    };
    const end = (reason) => {
      if (state.ended) return;
      state.ended = true;
      clearTimeout(state.deadline);
      clearTimeout(state.connectTimeout);
      this.connections.delete(state);
      releasePty();
      if (reason) send({ type: "error", message: reason });
      ws.close(1000);
      if (state.auditId && !state.ready)
        updateAudit("failed", reason || "SSH 连接在建立前已关闭");
    };
    state.end = end;
    state.deadline = setTimeout(
      () => end("SSH 连接验证超时，请重新连接"),
      10000,
    );
    ws.on("error", () => end());
    ws.on("close", () => end());
    ws.on("pong", () => {
      state.alive = true;
    });
    ws.on("message", async (raw, binary) => {
      if (state.ended) return;
      try {
        if (!this.store.sessionByHash(state.hash)) {
          end("面板登录已失效，SSH 连接已断开");
          return;
        }
        const m = binary ? null : message.parse(JSON.parse(raw.toString()));
        if (!m) throw new Error();
        if (m.type === "connect") {
          if (state.authenticated) throw new Error();
          const ticket = this.tickets.get(m.ticket);
          if (
            !ticket ||
            ticket.hash !== state.hash ||
            ticket.until <= Date.now()
          ) {
            end("SSH 连接凭证已失效，请重新连接");
            return;
          }
          this.tickets.delete(m.ticket);
          state.authenticated = true;
          state.target = ticket.target;
          state.auditId = this.store.audit({
            account: ticket.target.accountId,
            action: "ssh-connect",
            target: ticket.target.id,
            status: "submitted",
            detail: "正在建立 SSH 连接",
          });
          clearTimeout(state.deadline);
          state.connectTimeout = setTimeout(
            () => end("SSH 连接超时，请检查实例状态与 SSH 端口"),
            40000,
          );
          const details = await this.gateway.instanceAccessDetails(
            ticket.target,
          );
          if (state.ended || !this.store.sessionByHash(state.hash)) {
            end();
            return;
          }
          const opened = await this.track(
            Promise.resolve(
              this.opener(
                details,
                { cols: m.cols, rows: m.rows },
                {
                  onError: () => end("SSH 终端连接已中断，请重新连接"),
                },
              ),
            ),
          );
          state.opened = opened;
          if (state.ended) {
            releasePty();
            return;
          }
          if (!this.store.sessionByHash(state.hash)) {
            end();
            return;
          }
          this.ensureAccount(ticket.target.accountId);
          send({
            type: "connecting",
            username: opened.username,
            host: opened.host,
          });
          if (state.ended) return;
          let buffer = "";
          state.ready = false;
          state.dataListener = opened.terminal.onData((data) => {
            if (state.ended) return;
            if (ws.bufferedAmount > 1024 * 1024) {
              end("终端输出过快，连接已断开，请重新连接");
              return;
            }
            if (!state.ready) {
              buffer += data;
              const index = buffer.indexOf(opened.marker);
              if (index < 0) {
                const count = Math.max(0, buffer.length - opened.marker.length);
                if (count)
                  send({ type: "output", data: buffer.slice(0, count) });
                buffer = buffer.slice(count);
                return;
              }
              data =
                buffer.slice(0, index) +
                buffer.slice(index + opened.marker.length);
              buffer = "";
              state.ready = true;
              clearTimeout(state.connectTimeout);
              send({
                type: "ready",
                username: opened.username,
                host: opened.host,
              });
              updateAudit(
                "success",
                `SSH 连接已建立：${opened.username}@${opened.host}`,
              );
            }
            send({ type: "output", data });
          });
          state.exitListener = opened.terminal.onExit(({ exitCode }) => {
            if (state.ended) return;
            state.exited = true;
            if (buffer) send({ type: "output", data: buffer });
            send({ type: "exit", code: exitCode });
            end(
              state.ready
                ? undefined
                : `SSH 连接未建立，OpenSSH 已退出（退出码 ${exitCode}）`,
            );
          });
        } else {
          if (!state.opened) throw new Error();
          if (m.type === "input") {
            if (state.ready) state.opened.terminal.write(m.data);
          } else state.opened.terminal.resize(m.cols, m.rows);
        }
      } catch (e) {
        const reason =
          e instanceof z.ZodError || e instanceof SyntaxError
            ? "终端请求格式无效"
            : scrubError(e);
        end(reason || "SSH 连接失败，请重新连接");
      }
    });
  }
  sweep() {
    for (const [key, t] of this.tickets)
      if (t.until <= Date.now() || !this.store.sessionByHash(t.hash))
        this.tickets.delete(key);
    for (const c of this.connections) {
      if (!this.store.sessionByHash(c.hash)) {
        c.end("面板登录已失效，SSH 连接已断开");
        continue;
      }
      if (c.target && !this.store.hasAccount(c.target.accountId)) {
        c.end("AWS 账户已移除，SSH 连接已断开");
        continue;
      }
      if (!c.alive) {
        c.end();
        continue;
      }
      c.alive = false;
      c.ws.ping();
    }
  }
  revoke(hash) {
    for (const [key, t] of this.tickets)
      if (t.hash === hash) this.tickets.delete(key);
    for (const c of this.connections)
      if (c.hash === hash) c.end("面板已退出登录，SSH 连接已断开");
  }
  async close() {
    if (!this.closed) {
      this.closed = true;
      this.store.onClose.delete(this.stop);
      clearInterval(this.timer);
      this.tickets.clear();
      for (const c of this.connections) c.end();
      this.track(new Promise((resolve) => this.wss.close(resolve)));
    }
    while (this.pending.size) await Promise.allSettled(this.pending);
  }
}
