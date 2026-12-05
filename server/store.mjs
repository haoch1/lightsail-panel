import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { auditDefaultDetail } from "../shared/audit-actions.ts";

const billingMonth = (value) =>
  typeof value === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
const START_ATTEMPTS = 3;

// traffic_limits stores JSON, so introducing optional ownership/intent fields is
// a backwards-compatible schema evolution. In particular, never backfill
// autoStoppedMonth from lastStoppedAt or a legacy pendingStop: they are not proof
// that this rule actually stopped the instance.
function clearTrafficStopIntent(rule) {
  rule.pendingStop = false;
  for (const field of [
    "pendingStopMonth",
    "pendingStopAuditId",
    "pendingStopDetail",
    "pendingStopAt",
    "stopAccepted",
    "stopAcceptedAt",
    "stopOperations",
    "stopResponseUncertain",
  ])
    delete rule[field];
}

function clearTrafficStartIntent(rule) {
  for (const field of [
    "pendingStart",
    "startAuditId",
    "startAttempts",
    "startRetryAt",
  ])
    delete rule[field];
}

export class Store {
  onClose = new Set();
  onEvent = new Set();
  _accountsCache = null;
  #statements = new Map();
  prepare(sql) {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }
  emit(type, data) {
    for (const listener of [...this.onEvent]) {
      try {
        listener(type, data);
      } catch {
        this.onEvent.delete(listener);
      }
    }
  }
  constructor(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const keyPath = join(dir, "encryption.key");
    const supplied = process.env.ENCRYPTION_KEY;
    if (supplied) {
      this.key = Buffer.from(supplied, "base64");
      if (this.key.length !== 32)
        throw new Error("ENCRYPTION_KEY 必须为 32 字节的 Base64 编码");
    } else {
      if (!existsSync(keyPath))
        writeFileSync(keyPath, randomBytes(32), { mode: 0o600, flag: "wx" });
      this.key = readFileSync(keyPath);
    }
    this.db = new DatabaseSync(join(dir, "panel.sqlite"));
    this.db
      .exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS config(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,meta TEXT NOT NULL,secret TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,csrf TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires);
      CREATE TABLE IF NOT EXISTS traffic_limits(id TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS traffic_limits_due ON traffic_limits(coalesce(json_extract(body,'$.nextCheckAt'),0))
        WHERE json_extract(body,'$.enabled')=1 AND json_extract(body,'$.status') IS NOT 'paused';
      CREATE TABLE IF NOT EXISTS resource_snapshots(key TEXT PRIMARY KEY,account_id TEXT NOT NULL,at INTEGER NOT NULL,expires INTEGER NOT NULL,value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS resource_snapshots_chronological ON resource_snapshots(at);
      DROP INDEX IF EXISTS resource_snapshots_at;
      CREATE INDEX IF NOT EXISTS resource_snapshots_account ON resource_snapshots(account_id);
      CREATE TABLE IF NOT EXISTS launch_network(id TEXT PRIMARY KEY,body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS launch_network_status ON launch_network(json_extract(body, '$.status'));
      CREATE INDEX IF NOT EXISTS launch_network_at ON launch_network(json_extract(body, '$.at'));
      CREATE INDEX IF NOT EXISTS launch_network_scope_at ON launch_network(json_extract(body,'$.accountId'),json_extract(body,'$.region'),json_extract(body,'$.at'));
      CREATE INDEX IF NOT EXISTS launch_network_audit ON launch_network(json_extract(body,'$.auditId'));
      CREATE TABLE IF NOT EXISTS audit(id TEXT PRIMARY KEY,at TEXT NOT NULL,account TEXT,action TEXT NOT NULL,target TEXT,status TEXT NOT NULL,detail TEXT);
      CREATE INDEX IF NOT EXISTS audit_chronological ON audit(at);
      DROP INDEX IF EXISTS audit_at;
      CREATE TRIGGER IF NOT EXISTS audit_retention AFTER INSERT ON audit
        WHEN (SELECT count(*) FROM audit)>5000 BEGIN
          DELETE FROM audit WHERE rowid=(SELECT rowid FROM audit ORDER BY at,rowid LIMIT 1);
        END;
      CREATE TRIGGER IF NOT EXISTS snapshot_retention AFTER INSERT ON resource_snapshots
        WHEN (SELECT count(*) FROM resource_snapshots)>5000 BEGIN
          DELETE FROM resource_snapshots WHERE rowid=(SELECT rowid FROM resource_snapshots ORDER BY at,rowid LIMIT 1);
        END;`);
  }
  config(key, value) {
    if (value !== undefined) {
      const json = JSON.stringify(value);
      this.prepare("INSERT OR REPLACE INTO config VALUES(?,?)").run(key, json);
      return JSON.parse(json);
    }
    return JSON.parse(
      this.prepare("SELECT value FROM config WHERE key=?").get(key)?.value ??
        "null",
    );
  }
  encrypt(value) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const body = Buffer.concat([
      cipher.update(JSON.stringify(value), "utf8"),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
  }
  decrypt(value) {
    const b = Buffer.from(value, "base64");
    const cipher = createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
    cipher.setAuthTag(b.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([cipher.update(b.subarray(28)), cipher.final()]).toString(),
    );
  }
  setPassword(password) {
    const salt = randomBytes(16).toString("hex");
    const admin = {
      salt,
      hash: scryptSync(password, salt, 64).toString("hex"),
    };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.config("admin", admin);
      this.db.exec("DELETE FROM sessions; COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  verifyPassword(password) {
    const a = this.config("admin");
    return (
      !!a &&
      timingSafeEqual(
        Buffer.from(a.hash, "hex"),
        scryptSync(password, a.salt, 64),
      )
    );
  }
  createSession(hours = 720) {
    if (!Number.isInteger(hours) || hours < 1 || hours > 2160)
      throw new Error("登录有效期须为 1–2160 小时");
    this.prepare("DELETE FROM sessions WHERE expires<?").run(Date.now());
    const token = randomBytes(32).toString("hex");
    const csrf = randomBytes(24).toString("hex");
    const expires = Date.now() + hours * 3600000;
    this.prepare("INSERT INTO sessions VALUES(?,?,?)").run(
      this.hash(token),
      csrf,
      expires,
    );
    return { token, csrf, expires };
  }
  hash(token) {
    return createHash("sha256").update(token).digest("hex");
  }
  session(token) {
    if (!token) return null;
    return this.sessionByHash(this.hash(token));
  }
  sessionByHash(hash) {
    return (
      this.prepare("SELECT * FROM sessions WHERE hash=? AND expires>?").get(
        hash,
        Date.now(),
      ) ?? null
    );
  }
  renewSession(token, hours) {
    if (!Number.isInteger(hours) || hours < 1 || hours > 2160)
      throw new Error("登录有效期须为 1–2160 小时");
    if (!token) return null;
    const now = Date.now();
    const expires = now + hours * 3600000;
    const changed = this.prepare(
      "UPDATE sessions SET expires=? WHERE hash=? AND expires>?",
    ).run(expires, this.hash(token), now).changes;
    return changed ? { expires } : null;
  }
  deleteSession(token) {
    if (token)
      this.prepare("DELETE FROM sessions WHERE hash=?").run(this.hash(token));
  }
  accounts() {
    if (!this._accountsCache) {
      this._accountsCache = this.prepare("SELECT id,meta FROM accounts")
        .all()
        .map((r) => ({ id: r.id, ...JSON.parse(r.meta) }));
    }
    return this._accountsCache.map((a) => ({ ...a }));
  }
  account(id) {
    const r = this.prepare("SELECT * FROM accounts WHERE id=?").get(id);
    if (!r) {
      const e = new Error("AWS 账户不存在");
      e.status = 404;
      throw e;
    }
    return {
      id: r.id,
      ...JSON.parse(r.meta),
      credentials: this.decrypt(r.secret),
    };
  }
  hasAccount(id) {
    return !!this.prepare("SELECT 1 FROM accounts WHERE id=?").get(id);
  }
  saveAccount(meta, credentials, id = randomUUID()) {
    this._accountsCache = null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.prepare("INSERT OR REPLACE INTO accounts VALUES(?,?,?)").run(
        id,
        JSON.stringify(meta),
        this.encrypt(credentials),
      );
      this.prepare(
        "DELETE FROM resource_snapshots WHERE account_id=? OR account_id='all'",
      ).run(id);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return { id, ...meta };
  }
  deleteAccount(id) {
    this._accountsCache = null;
    this.db.exec("BEGIN");
    let audits = [];
    try {
      this.prepare("DELETE FROM accounts WHERE id=?").run(id);
      this.prepare(
        "DELETE FROM resource_snapshots WHERE account_id=? OR account_id='all'",
      ).run(id);
      audits = this.prepare(
        "SELECT body FROM traffic_limits WHERE json_extract(body, '$.accountId')=?",
      )
        .all(id)
        .flatMap((row) =>
          this.#cancelTrafficAudits(
            JSON.parse(row.body),
            "账户已移除，取消自动操作的后续处理；请核实实例状态",
          ),
        );
      this.prepare(
        "DELETE FROM traffic_limits WHERE json_extract(body, '$.accountId')=?",
      ).run(id);
      this.prepare(
        "DELETE FROM launch_network WHERE json_extract(body, '$.accountId')=?",
      ).run(id);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    for (const row of audits) if (row) this.emit("audit", row);
  }
  snapshots() {
    return this.prepare(
      "SELECT * FROM resource_snapshots ORDER BY at DESC LIMIT 5000",
    )
      .all()
      .map((row) => ({ ...row, value: JSON.parse(row.value) }));
  }
  saveSnapshot(key, accountId, at, expires, value) {
    // Removed accounts must never be restored by an earlier in-flight read.
    return !!this.prepare(
      `INSERT INTO resource_snapshots(key,account_id,at,expires,value)
      SELECT ?,?,?,?,? WHERE ?='all' OR EXISTS (SELECT 1 FROM accounts WHERE id=?)
      ON CONFLICT(key) DO UPDATE SET at=excluded.at,expires=excluded.expires,value=excluded.value`,
    ).run(
      key,
      accountId,
      at,
      expires,
      JSON.stringify(value),
      accountId,
      accountId,
    ).changes;
  }
  rekeySnapshots(changes, notificationState = false) {
    const remove = this.prepare(
      notificationState
        ? "DELETE FROM notification_state WHERE key=? RETURNING at, body AS value"
        : "DELETE FROM resource_snapshots WHERE key=? RETURNING account_id,at,expires,value",
    );
    const restore = this.prepare(
      notificationState
        ? `INSERT INTO notification_state VALUES(?,?,?)
        ON CONFLICT(key) DO UPDATE SET at=excluded.at,body=excluded.body WHERE excluded.at>notification_state.at`
        : `INSERT INTO resource_snapshots VALUES(?,?,?,?,?)
        ON CONFLICT(key) DO UPDATE SET at=excluded.at,expires=excluded.expires,value=excluded.value
        WHERE excluded.at>resource_snapshots.at`,
    );
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [old, key] of changes) {
        const row = remove.get(old);
        if (!row || !key) continue;
        if (notificationState) restore.run(key, row.at, row.value);
        else restore.run(key, row.account_id, row.at, row.expires, row.value);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  expireSnapshot(key) {
    this.prepare("UPDATE resource_snapshots SET expires=0 WHERE key=?").run(
      key,
    );
  }
  deleteSnapshot(key) {
    this.prepare("DELETE FROM resource_snapshots WHERE key=?").run(key);
  }
  #insertAudit({
    account = "",
    action,
    target = "",
    status = "success",
    detail = "",
  }) {
    const id = randomUUID();
    return this.prepare(
      "INSERT INTO audit VALUES(?,?,?,?,?,?,?) RETURNING *",
    ).get(
      id,
      new Date().toISOString(),
      account,
      action,
      target,
      status,
      (detail || auditDefaultDetail(action, status)).slice(0, 4000),
    );
  }
  audit(input) {
    const row = this.#insertAudit(input);
    this.emit("audit", row);
    return row.id;
  }
  #changeAudit(id, { status, detail }) {
    const text = (detail || auditDefaultDetail("", status)).slice(0, 4000);
    return this.prepare(
      "UPDATE audit SET status=?,detail=? WHERE id=? AND status='submitted' AND (status<>? OR detail<>?) RETURNING *",
    ).get(status, text, id, status, text);
  }
  updateAudit(id, result) {
    const row = this.#changeAudit(id, result);
    if (row) this.emit("audit", row);
    return row ? 1 : 0;
  }
  logs() {
    return this.prepare(
      "SELECT * FROM audit ORDER BY at DESC,rowid DESC LIMIT 200",
    ).all();
  }
  logPage(requestedPage) {
    const size = 30;
    const total = this.prepare("SELECT count(*) AS total FROM audit").get()
      .total;
    const page = Math.min(
      requestedPage,
      Math.max(0, Math.ceil(total / size) - 1),
    );
    const items = this.prepare(
      "SELECT * FROM audit ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?",
    ).all(size, page * size);
    return { items, total, page, size };
  }
  clearLogs() {
    const deleted = Number(this.prepare("DELETE FROM audit").run().changes);
    this.emit("audit");
    return deleted;
  }
  saveLaunchNetwork(job) {
    const progress = (value) =>
      JSON.stringify(
        value && [
          value.status,
          (value.instances || []).map((item) => [
            item.name,
            item.stage,
            item.detail,
          ]),
        ],
      );
    const previous = progress(this.launchNetwork(job.id));
    this.prepare("INSERT OR REPLACE INTO launch_network VALUES(?,?)").run(
      job.id,
      JSON.stringify(job),
    );
    if (previous !== progress(job)) this.emit("operations");
  }
  launchNetwork(id) {
    const row = this.prepare("SELECT body FROM launch_network WHERE id=?").get(
      id,
    );
    return row ? JSON.parse(row.body) : null;
  }
  latestInstanceJob(accountId, region, name) {
    const row = this.prepare(
      `SELECT body FROM launch_network
      WHERE json_extract(body, '$.accountId')=? AND json_extract(body, '$.region')=?
      AND (json_extract(body, '$.action')='launch' OR json_extract(body, '$.resource')='instances')
      AND EXISTS (SELECT 1 FROM json_each(body, '$.instances') WHERE json_extract(value, '$.name')=?)
      ORDER BY json_extract(body, '$.at') DESC LIMIT 1`,
    ).get(accountId, region, name);
    return row ? JSON.parse(row.body) : null;
  }
  launchNetworks({ pendingOnly = false, recentSince } = {}) {
    const query = pendingOnly
      ? "SELECT body FROM launch_network WHERE json_extract(body, '$.status')='pending'"
      : recentSince !== undefined
        ? "SELECT body FROM launch_network WHERE json_extract(body, '$.status')='pending' OR json_extract(body, '$.at')>?"
        : "SELECT body FROM launch_network";
    return this.prepare(query)
      .all(...(pendingOnly || recentSince === undefined ? [] : [recentSince]))
      .map((r) => JSON.parse(r.body));
  }
  trafficLimit(id) {
    const row = this.prepare("SELECT body FROM traffic_limits WHERE id=?").get(
      id,
    );
    return row ? JSON.parse(row.body) : null;
  }
  trafficLimits() {
    return this.prepare("SELECT body FROM traffic_limits")
      .all()
      .map((r) => JSON.parse(r.body));
  }
  dueTrafficLimits(now) {
    return this.prepare(
      `SELECT body FROM traffic_limits WHERE json_extract(body,'$.enabled')=1
      AND json_extract(body,'$.status') IS NOT 'paused' AND coalesce(json_extract(body,'$.nextCheckAt'),0)<=?`,
    )
      .all(now)
      .map((r) => JSON.parse(r.body));
  }
  saveTrafficLimit(rule) {
    this.prepare("INSERT OR REPLACE INTO traffic_limits VALUES(?,?)").run(
      rule.key,
      JSON.stringify(rule),
    );
  }
  // Guard workers may share a database but not a process. Read, compare, and
  // write the latest JSON under SQLite's writer lock. Audit intent is committed
  // in that same transaction *before* sending AWS mutations; emit only after
  // commit so observers cannot see an audit whose claim was rolled back.
  #trafficTransition(key, transition) {
    this.db.exec("BEGIN IMMEDIATE");
    let outcome;
    try {
      outcome = transition(this.trafficLimit(key));
      if (outcome) this.saveTrafficLimit(outcome.rule);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    for (const row of outcome?.audits || []) if (row) this.emit("audit", row);
    return outcome?.value ?? null;
  }
  #activeTrafficRule(rule, revision) {
    return (
      rule?.enabled && rule.revision === revision && rule.status !== "paused"
    );
  }
  #trafficMatches(rule, expected) {
    return Object.entries(expected).every(([field, value]) =>
      isDeepStrictEqual(rule[field], value),
    );
  }
  #cancelTrafficAudits(rule, detail) {
    const ids = new Set([
      rule?.pendingStopAuditId,
      rule?.pendingStart?.auditId,
      rule?.startAuditId,
    ]);
    return [...ids]
      .filter(Boolean)
      .map((id) => this.#changeAudit(id, { status: "failed", detail }));
  }
  replaceTrafficLimit(rule, previousRevision) {
    return !!this.#trafficTransition(rule.key, (current) => {
      if (
        current?.revision !== previousRevision ||
        !this.hasAccount(rule.accountId)
      )
        return null;
      const next = { ...rule };
      // Editing/disabling a rule retires unresolved mutation intents. Only an
      // already proven ownership marker for the same ARN can survive an edit.
      if (
        !next.enabled ||
        !current?.enabled ||
        current.status === "paused" ||
        current.pendingStop ||
        current.pendingStart ||
        current.startAuditId ||
        !billingMonth(next.autoStoppedMonth) ||
        current.autoStoppedMonth !== next.autoStoppedMonth ||
        current.instanceArn !== next.instanceArn
      )
        delete next.autoStoppedMonth;
      clearTrafficStopIntent(next);
      clearTrafficStartIntent(next);
      const audits = this.#cancelTrafficAudits(
        current,
        "规则已重新保存或关闭，取消原自动操作的后续处理；请核实实例状态",
      );
      return { rule: next, value: true, audits };
    });
  }
  patchTrafficLimit(key, revision, patch, expected = {}) {
    return this.#trafficTransition(key, (rule) => {
      if (
        !this.#activeTrafficRule(rule, revision) ||
        !this.#trafficMatches(rule, expected)
      )
        return null;
      Object.assign(rule, patch);
      // Undefined is a deletion when materializing the durable JSON.
      for (const field of Object.keys(patch))
        if (patch[field] === undefined) delete rule[field];
      return { rule, value: rule };
    });
  }
  cancelTrafficRestart(key, expectedRevision, expected = {}, nextCheckAt) {
    return this.#trafficTransition(key, (rule) => {
      if (
        !rule ||
        (expectedRevision !== undefined &&
          (!this.#activeTrafficRule(rule, expectedRevision) ||
            !this.#trafficMatches(rule, expected)))
      )
        return null;
      const audits = this.#cancelTrafficAudits(
        rule,
        "检测到实例手动操作或状态变化，取消自动恢复意图；请核实实例状态",
      );
      // Invalidate previously captured revisions even across different workers.
      rule.revision = randomUUID();
      delete rule.autoStoppedMonth;
      clearTrafficStopIntent(rule);
      clearTrafficStartIntent(rule);
      if (rule.enabled && rule.status !== "paused") rule.status = "waiting";
      if (Number.isFinite(nextCheckAt))
        rule.nextCheckAt = Math.max(rule.nextCheckAt ?? 0, nextCheckAt);
      return { rule, value: rule, audits };
    });
  }
  pauseTrafficLimit(key, revision, expected, detail, checkedAt) {
    return this.#trafficTransition(key, (rule) => {
      if (
        !this.#activeTrafficRule(rule, revision) ||
        !this.#trafficMatches(rule, expected)
      )
        return null;
      // A paused rule won't be scheduled again, so retire its unresolved
      // audits and restart ownership together rather than leaving a submitted
      // row or stale resume trigger behind after an IAM/ARN failure.
      const audits = this.#cancelTrafficAudits(rule, detail);
      delete rule.autoStoppedMonth;
      clearTrafficStopIntent(rule);
      clearTrafficStartIntent(rule);
      Object.assign(rule, { status: "paused", detail, checkedAt });
      return { rule, value: rule, audits };
    });
  }
  beginTrafficStop(key, revision, month, detail, now = Date.now()) {
    return this.#trafficTransition(key, (rule) => {
      if (
        !this.#activeTrafficRule(rule, revision) ||
        rule.pendingStop ||
        rule.pendingStart ||
        rule.startAuditId ||
        rule.autoStoppedMonth ||
        (month !== undefined && !billingMonth(month))
      )
        return null;
      rule.pendingStop = true;
      rule.status = "stopping";
      if (month === undefined) return { rule, value: true };
      const audit = this.#insertAudit({
        account: rule.accountId,
        action: "traffic-auto-stop",
        target: rule.id,
        status: "submitted",
        detail,
      });
      Object.assign(rule, {
        pendingStopMonth: month,
        pendingStopAuditId: audit.id,
        pendingStopAt: now,
        pendingStopDetail: detail,
      });
      return { rule, value: audit.id, audits: [audit] };
    });
  }
  finishTrafficStop(key, revision, auditId, patch, result, expected = {}) {
    return this.#trafficTransition(key, (rule) => {
      if (
        !this.#activeTrafficRule(rule, revision) ||
        !auditId ||
        !rule.pendingStop ||
        rule.pendingStopAuditId !== auditId ||
        !this.#trafficMatches(rule, expected)
      )
        return null;
      const accepted = rule.stopAccepted === true;
      const month = rule.pendingStopMonth;
      Object.assign(rule, patch);
      clearTrafficStopIntent(rule);
      // Refuse ownership if the caller cannot demonstrate a durable accepted
      // stop followed by stopped-state confirmation, never from legacy rows.
      if (
        result.status !== "success" ||
        !accepted ||
        !billingMonth(month) ||
        !billingMonth(rule.autoStoppedMonth) ||
        rule.autoStoppedMonth < month
      )
        delete rule.autoStoppedMonth;
      else clearTrafficStartIntent(rule);
      const audit = this.#changeAudit(auditId, result);
      return { rule, value: rule, audits: [audit] };
    });
  }
  beginTrafficStart(key, revision, month, detail, now = Date.now()) {
    return this.#trafficTransition(key, (rule) => {
      if (
        !this.#activeTrafficRule(rule, revision) ||
        !billingMonth(month) ||
        !Number.isFinite(new Date(now).getTime()) ||
        month !== new Date(now).toISOString().slice(0, 7) ||
        !billingMonth(rule.autoStoppedMonth) ||
        rule.autoStoppedMonth >= month ||
        rule.pendingStop ||
        rule.pendingStart ||
        (rule.startRetryAt ?? 0) > now ||
        (rule.startAttempts ?? 0) >= START_ATTEMPTS
      )
        return null;
      let audit;
      if (rule.startAuditId) {
        // Retrying must not recreate a row the user has cleared or the
        // retention policy has evicted (same lifecycle contract as updates).
        audit = this.#changeAudit(rule.startAuditId, {
          status: "submitted",
          detail,
        });
      } else {
        audit = this.#insertAudit({
          account: rule.accountId,
          action: "traffic-auto-start",
          target: rule.id,
          status: "submitted",
          detail,
        });
        rule.startAuditId = audit.id;
      }
      const attempt = (rule.startAttempts ?? 0) + 1;
      rule.startAttempts = attempt;
      delete rule.startRetryAt;
      rule.pendingStart = {
        month,
        auditId: rule.startAuditId,
        attempt,
        at: now,
      };
      rule.status = "starting";
      return { rule, value: rule.startAuditId, audits: [audit] };
    });
  }
  finishTrafficStart(
    key,
    revision,
    auditId,
    patch,
    result,
    attempt,
    expected = {},
  ) {
    return this.#trafficTransition(key, (rule) => {
      if (
        !this.#activeTrafficRule(rule, revision) ||
        !auditId ||
        rule.pendingStart?.auditId !== auditId ||
        rule.pendingStart.attempt !== attempt ||
        !this.#trafficMatches(rule, expected)
      )
        return null;
      Object.assign(rule, patch);
      delete rule.pendingStart;
      if (result.status === "submitted" && attempt >= START_ATTEMPTS) {
        result = {
          status: "failed",
          detail: `${result.detail}；自动重试次数已用尽`,
        };
        rule.status = "error";
        rule.detail = result.detail;
      }
      // Confirmed, retryable rejections keep the same processing audit. Any
      // terminal outcome consumes the ownership marker and retry state.
      if (result.status !== "submitted") {
        delete rule.autoStoppedMonth;
        clearTrafficStartIntent(rule);
      }
      const audit = this.#changeAudit(auditId, result);
      return { rule, value: rule, audits: [audit] };
    });
  }
  close() {
    if (!this.db.isOpen) return;
    const errors = [];
    for (const stop of this.onClose) {
      try {
        stop();
      } catch (error) {
        errors.push(error);
      }
    }
    this.onClose.clear();
    this.onEvent.clear();
    this.#statements.clear();
    this.db.close();
    if (errors.length) throw new AggregateError(errors, "关闭后台服务失败");
  }
}
