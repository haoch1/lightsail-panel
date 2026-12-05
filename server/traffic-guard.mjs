import { randomUUID } from "node:crypto";
import { AUTO_REFRESH_MS, nextRefreshAt } from "../shared/refresh-policy.ts";
import { trafficRange } from "../shared/traffic.mjs";
import { error, mapLimit, paginate, scrubError } from "./aws/shared.mjs";
export const TRAFFIC_CHECK_MS = AUTO_REFRESH_MS;
export const trafficLimitKey = (t) =>
  JSON.stringify([t.accountId, t.region, t.id]);

// Lightsail's allowance resets at 00:00 UTC on the first of each calendar
// month. The user's UTC offset is for display only, not billing or protection.
const billingMonth = (time) => new Date(time).toISOString().slice(0, 7);
const billingWindow = (time) => trafficRange("month", new Date(time), 0);
const CONFIRM_MS = 15 * 60_000;
const START_ATTEMPTS = 3;
const denied = (e) =>
  [
    "AccessDeniedException",
    "UnauthorizedException",
    "UnauthenticatedException",
    "UnrecognizedClientException",
    "InvalidClientTokenId",
    "ExpiredTokenException",
  ].includes(e.name) || [401, 403].includes(e.$metadata?.httpStatusCode);
// Only an explicit rejection (or the local resource lock, before submission)
// is retryable. A transport timeout or AWS 5xx might have accepted the request.
const retryableRejection = (e) =>
  [
    "ThrottlingException",
    "TooManyRequestsException",
    "OperationInProgressException",
  ].includes(e.name) ||
  e.$metadata?.httpStatusCode === 429 ||
  e.status === 409;
const definiteRejection = (e) =>
  denied(e) ||
  retryableRejection(e) ||
  e.name === "NotFoundException" ||
  (e.$metadata?.httpStatusCode >= 400 &&
    e.$metadata?.httpStatusCode < 500 &&
    e.$metadata?.httpStatusCode !== 408);
const operationsOf = (result) =>
  result?.operations || (result?.operation ? [result.operation] : []);
const operationIds = (result) =>
  operationsOf(result)
    .map((o) => o.id)
    .filter(Boolean);
const starting = (state) => ["running", "pending", "starting"].includes(state);
const ownership = (rule) => ({
  pendingStop: rule.pendingStop,
  pendingStopAuditId: rule.pendingStopAuditId,
  stopAccepted: rule.stopAccepted,
  stopOperations: rule.stopOperations,
  stopResponseUncertain: rule.stopResponseUncertain,
  pendingStart: rule.pendingStart,
  autoStoppedMonth: rule.autoStoppedMonth,
  startAttempts: rule.startAttempts,
  startAuditId: rule.startAuditId,
  startRetryAt: rule.startRetryAt,
});
const clearRestart = {
  autoStoppedMonth: undefined,
  startAttempts: undefined,
  startAuditId: undefined,
  startRetryAt: undefined,
};

// Rules are opt-in, bound to the resource ARN, and independent of browser sessions.
// Persist intent and its lifecycle audit before submitting either mutation.
// An ambiguous response never causes a blind replay after a crash or restart.
export class TrafficGuard {
  constructor(store, gateway, onStop = () => {}, clock = Date.now) {
    Object.assign(this, {
      store,
      gateway,
      onStop,
      clock,
      busy: false,
      closed: false,
    });
    this.stop = () => {
      this.closed = true;
      clearTimeout(this.timer);
      store.onClose.delete(this.stop);
    };
    store.onClose.add(this.stop);
  }
  start() {
    if (this.timer || this.closed || this.draining) return;
    const schedule = () => {
      if (this.closed || this.draining) return;
      this.timer = setTimeout(
        () => {
          this.kick();
          schedule();
        },
        nextRefreshAt(this.clock()) - this.clock(),
      );
      this.timer.unref();
    };
    schedule();
    this.kick();
  }
  kick() {
    if (this.closed || this.draining) return;
    if (this.busy) {
      this.requested = true;
      return;
    }
    void this.tick().catch((e) => {
      if (!this.closed) console.error("Traffic guard:", scrubError(e));
    });
  }
  active(rule) {
    if (this.closed) return false;
    const current = this.store.trafficLimit(rule.key);
    return (
      current?.enabled &&
      current.status !== "paused" &&
      current.revision === rule.revision
    );
  }
  saveProgress(rule, patch, expected = ownership(rule)) {
    if (this.closed) return false;
    const current = this.store.patchTrafficLimit(
      rule.key,
      rule.revision,
      patch,
      expected,
    );
    if (!current) return false;
    for (const key of Object.keys(rule)) delete rule[key];
    Object.assign(rule, current);
    return true;
  }
  async instance(t) {
    const account = this.store.account(t.accountId);
    const { instance } = await this.gateway.send(
      account,
      "lightsail",
      t.region,
      "GetInstance",
      { instanceName: t.id },
    );
    if (!instance?.arn || !instance.bundleId)
      throw error("无法确认实例身份与套餐", 409);
    return instance;
  }
  async allowance(t, bundleId) {
    const account = this.store.account(t.accountId);
    const bundles = await paginate(
      (p) =>
        this.gateway.send(account, "lightsail", t.region, "GetBundles", {
          ...p,
          includeInactive: true,
        }),
      "bundles",
      "nextPageToken",
      "pageToken",
    );
    const gb = bundles.find(
      (b) => b.bundleId === bundleId,
    )?.transferPerMonthInGb;
    if (!Number.isFinite(gb) || gb <= 0)
      throw error("当前套餐未返回有效流量额度，无法自动停止", 409);
    return gb * 1024 ** 3;
  }
  get(t) {
    return this.store.trafficLimit(trafficLimitKey(t));
  }
  async configure(input) {
    const key = trafficLimitKey(input);
    const previous = this.store.trafficLimit(key);
    this.store.account(input.accountId);
    // Turning a rule off works even when AWS is unavailable.
    let identity = previous?.instanceArn;
    let allowanceBytes = previous?.allowanceBytes;
    let state;
    if (input.enabled) {
      const instance = await this.instance(input);
      identity = instance.arn;
      state = instance.state?.name;
      allowanceBytes = await this.allowance(input, instance.bundleId);
    }
    if (this.closed) throw error("面板服务正在关闭", 503);
    if (!this.store.hasAccount(input.accountId))
      throw error("AWS 账户不存在", 404);
    if (this.store.trafficLimit(key)?.revision !== previous?.revision)
      throw error("规则已被修改，请重新加载后保存", 409);
    const rule = {
      ...input,
      key,
      revision: randomUUID(),
      instanceArn: identity,
      allowanceBytes,
      status: input.enabled ? "waiting" : "disabled",
      nextCheckAt: this.clock(),
      updatedAt: new Date(this.clock()).toISOString(),
      lastStoppedAt: previous?.lastStoppedAt,
      lastStartedAt: previous?.lastStartedAt,
      // Editing an active rule on the same stopped instance does not discard
      // proven ownership. Re-enabling, rebinding, or abandoning an unresolved
      // mutation never inherits restart intent from the previous revision.
      autoStoppedMonth:
        input.enabled &&
        previous?.enabled &&
        previous.status !== "paused" &&
        previous.instanceArn === identity &&
        state === "stopped" &&
        !previous.pendingStop &&
        !previous.pendingStart &&
        !previous.startAuditId
          ? previous.autoStoppedMonth
          : undefined,
    };
    if (!this.store.replaceTrafficLimit(rule, previous?.revision))
      throw error("规则已被修改，请重新加载后保存", 409);
    this.store.audit({
      account: input.accountId,
      action: "traffic-limit",
      target: input.id,
      detail: input.enabled
        ? "启用本月入站＋出站阈值 " + input.thresholdPercent + "%"
        : "关闭流量自动停止",
    });
    return this.get(input);
  }
  manualIntervention(target) {
    if (this.closed) return;
    this.store.cancelTrafficRestart(
      trafficLimitKey(target),
      undefined,
      {},
      nextRefreshAt(this.clock()),
    );
  }
  resourceUpdated(job) {
    if (this.closed || !(job.resources || []).includes("instances")) return;
    for (const item of job.instances.filter((i) => i.stage === "done")) {
      const target = {
        accountId: job.accountId,
        region: job.region,
        id: item.name,
      };
      let rule = this.get(target);
      if (!rule?.enabled || rule.lastResourceJob === job.id) continue;
      if (["start", "stop", "reboot", "terminate"].includes(job.action)) {
        this.manualIntervention(target);
        rule = this.get(target);
      }
      if (!rule?.enabled || rule.status === "paused") continue;
      this.saveProgress(rule, {
        lastResourceJob: job.id,
        nextCheckAt: this.clock(),
      });
    }
    this.kick();
  }
  async tick() {
    if (this.busy || this.closed || this.draining) return;
    this.busy = true;
    try {
      this.inFlight = mapLimit(
        this.store.dueTrafficLimits(this.clock()),
        2,
        (r) => this.check(r),
      );
      await this.inFlight;
    } finally {
      this.busy = false;
      this.inFlight = undefined;
      if (this.requested && !this.closed && !this.draining) {
        this.requested = false;
        this.kick();
      }
    }
  }
  async drain() {
    this.draining = true;
    clearTimeout(this.timer);
    try {
      await this.inFlight;
    } finally {
      this.stop();
    }
  }
  target(rule, action) {
    return {
      accountId: rule.accountId,
      region: rule.region,
      id: rule.id,
      service: "lightsail",
      action,
    };
  }
  async notify(rule, action, result, auditId, detail, phase) {
    try {
      await this.onStop(
        this.target(rule, action),
        result,
        auditId,
        detail,
        phase,
      );
    } catch (e) {
      // Notification/invalidation failures must not change the mutation outcome.
      console.error("Traffic guard resource update:", scrubError(e));
    }
  }
  async operations(rule, ids) {
    if (!ids?.length) return { complete: true };
    const account = this.store.account(rule.accountId);
    const operations = await mapLimit(ids, 2, async (operationId) => {
      try {
        return (
          await this.gateway.send(
            account,
            "lightsail",
            rule.region,
            "GetOperation",
            { operationId },
          )
        ).operation;
      } catch (e) {
        // Recently submitted operation records can be temporarily unavailable.
        if (e.name === "NotFoundException") return undefined;
        throw e;
      }
    });
    return {
      complete: operations.every((o) =>
        ["Succeeded", "Completed"].includes(o?.status),
      ),
      failed: operations.find((o) => o?.status === "Failed"),
      // An authoritative AWS completion time can distinguish a stop completed
      // just before month rollover from one only completed in the new month.
      completedAt:
        operations.length &&
        operations.every((o) =>
          Number.isFinite(new Date(o?.statusChangedAt).getTime()),
        )
          ? Math.max(
              ...operations.map((o) => new Date(o.statusChangedAt).getTime()),
            )
          : undefined,
    };
  }
  finishStop(rule, patch, status, detail) {
    return this.store.finishTrafficStop(
      rule.key,
      rule.revision,
      rule.pendingStopAuditId,
      patch,
      { status, detail },
      ownership(rule),
    );
  }
  finishStart(rule, patch, status, detail) {
    return this.store.finishTrafficStart(
      rule.key,
      rule.revision,
      rule.pendingStart.auditId,
      patch,
      { status, detail },
      rule.pendingStart.attempt,
      { pendingStart: rule.pendingStart },
    );
  }
  async confirmStop(rule, instance, now) {
    const state = instance.state?.name;
    const checkedAt = new Date(now).toISOString();
    // A legacy or unacknowledged stop intent proves no ownership. If the
    // machine is stopped we may clear the uncertainty, but never auto-start it.
    if (!rule.pendingStopAuditId) {
      if (state === "stopped")
        this.saveProgress(rule, {
          pendingStop: false,
          status: "stopped",
          checkedAt,
          detail: "实例已停止；旧版停止记录不具备自动恢复依据",
        });
      else
        this.saveProgress(rule, {
          status: "uncertain",
          checkedAt,
          detail: "旧版停止请求未确认；请核对实例状态",
        });
      return;
    }
    if (rule.stopAccepted) {
      const { complete, failed, completedAt } = await this.operations(
        rule,
        rule.stopOperations,
      );
      if (!this.active(rule)) return;
      if (failed) {
        const detail =
          "停止操作失败：" +
          scrubError({
            message:
              failed.errorDetails || failed.errorCode || "AWS 未返回详情",
          });
        this.finishStop(
          rule,
          {
            status: "paused",
            detail: detail + "；规则已暂停，请核对后重新保存",
            checkedAt,
          },
          "failed",
          detail,
        );
        return;
      }
      if (complete && state === "stopped") {
        // Operation lookup can take time: refresh identity and state before
        // assigning ownership to that observation.
        const live = await this.instance(rule);
        if (!this.active(rule)) return;
        if (live.arn !== rule.instanceArn) {
          this.pause(rule, "实例身份已变化，请核对后重新保存规则");
          return;
        }
        if (live.state?.name !== "stopped") {
          const detail = "停止操作已完成，但实例当前不再停止；取消自动恢复资格";
          this.finishStop(
            rule,
            { status: "waiting", detail, checkedAt, ...clearRestart },
            "success",
            detail,
          );
          return;
        }
        // Record the UTC billing month of confirmed stopped state, not a
        // submitted request's time or a legacy lastStoppedAt timestamp.
        const detail = "实例状态已确认：已停止；" + rule.pendingStopDetail;
        const observedAt = this.clock();
        const confirmedAt =
          completedAt >= rule.pendingStopAt && completedAt <= observedAt
            ? completedAt
            : observedAt;
        const updated = this.finishStop(
          rule,
          {
            status: "stopped",
            checkedAt: new Date(observedAt).toISOString(),
            lastStoppedAt: new Date(confirmedAt).toISOString(),
            autoStoppedMonth: billingMonth(confirmedAt),
            detail,
            lastError: undefined,
          },
          "success",
          detail,
        );
        if (updated)
          await this.notify(
            rule,
            "stop",
            {},
            rule.pendingStopAuditId,
            detail,
            "confirmed",
          );
        return;
      }
    }
    if (
      (!rule.stopAccepted &&
        rule.stopResponseUncertain &&
        state === "stopped") ||
      now - rule.pendingStopAt >= CONFIRM_MS
    ) {
      const detail =
        "停止请求结果无法确认归因；不会保留自动开机资格，请核对实例状态";
      this.finishStop(
        rule,
        {
          status: state === "stopped" ? "stopped" : "paused",
          checkedAt,
          detail,
          ...clearRestart,
        },
        "failed",
        detail,
      );
      return;
    }
    this.saveProgress(rule, {
      status: rule.stopAccepted ? "stopping" : "uncertain",
      checkedAt,
      detail: "正在核对停止请求及实例状态；不会重复提交",
    });
  }
  async failStart(rule, e, retry = false) {
    const detail = scrubError(e);
    const pause = denied(e) || e.name === "NotFoundException";
    const canRetry =
      retry && !pause && rule.pendingStart.attempt < START_ATTEMPTS;
    const now = this.clock();
    const message = canRetry
      ? `自动开机暂未执行（第 ${rule.pendingStart.attempt} 次）：${detail}；下次检查重试`
      : `自动开机失败：${detail}${pause ? "；规则已暂停，请处理后重新保存" : "；不会自动重复提交"}`;
    this.finishStart(
      rule,
      {
        status: pause ? "paused" : canRetry ? "stopped" : "error",
        checkedAt: new Date(now).toISOString(),
        detail: message,
        lastError: detail,
        ...(canRetry
          ? {
              startRetryAt: nextRefreshAt(now),
              nextCheckAt: nextRefreshAt(now),
            }
          : clearRestart),
      },
      canRetry ? "submitted" : "failed",
      message,
    );
  }
  async confirmStart(rule, instance, now) {
    const intent = rule.pendingStart;
    const state = instance.state?.name;
    const checkedAt = new Date(now).toISOString();
    if (state === "running") {
      const detail =
        `实例状态已确认：运行中；UTC ${intent.month} 流量额度已重置` +
        (intent.accepted ? "" : "；开机响应未确认，已通过实际状态核实");
      const updated = this.finishStart(
        rule,
        {
          ...clearRestart,
          status: "monitoring",
          checkedAt,
          lastStartedAt: checkedAt,
          detail,
          lastError: undefined,
          // Never display or evaluate the previous month's totals after restart.
          usedBytes: undefined,
          usedPercent: undefined,
          periodStart: undefined,
          metricEnd: undefined,
        },
        "success",
        detail,
      );
      if (updated)
        await this.notify(
          rule,
          "start",
          {},
          intent.auditId,
          detail,
          "confirmed",
        );
      return;
    }
    if (starting(state) && now - intent.at < CONFIRM_MS) {
      this.saveProgress(rule, {
        pendingStart: { ...intent, sawStarting: true },
        status: "starting",
        checkedAt,
        detail: "正在确认实例运行状态",
      });
      return;
    }
    if (
      intent.accepted &&
      intent.operations?.length &&
      state === "stopped" &&
      !intent.sawStarting
    ) {
      const { failed } = await this.operations(rule, intent.operations);
      if (!this.active(rule)) return;
      if (failed) {
        // GetOperation explicitly says the accepted operation failed; retry
        // only documented transient rejection codes, never a timeout.
        const e = Object.assign(
          new Error(
            failed.errorDetails || failed.errorCode || "AWS 开机操作失败",
          ),
          {
            name: failed.errorCode || "Error",
          },
        );
        await this.failStart(
          rule,
          e,
          retryableRejection(e) || e.name === "ServiceException",
        );
        return;
      }
    }
    if (
      (intent.sawStarting && state === "stopped") ||
      now - intent.at >= CONFIRM_MS
    ) {
      await this.failStart(
        rule,
        new Error("开机结果无法确认，实例未持续运行；请手动核对"),
      );
      return;
    }
    this.saveProgress(rule, {
      status: intent.accepted ? "starting" : "uncertain",
      checkedAt,
      detail: "正在核对开机请求结果；不会重复提交",
    });
  }
  async submitStart(rule, now) {
    const month = billingMonth(now);
    if (
      this.draining ||
      !this.active(rule) ||
      billingMonth(this.clock()) !== month
    )
      return;
    const detail = `UTC ${month} 流量额度已重置；上次流量保护停止月份：${rule.autoStoppedMonth}`;
    const auditId = this.store.beginTrafficStart(
      rule.key,
      rule.revision,
      month,
      detail,
      now,
    );
    if (!auditId) return;
    const claimed = this.store.trafficLimit(rule.key);
    if (
      !claimed?.pendingStart ||
      claimed.revision !== rule.revision ||
      claimed.pendingStart.auditId !== auditId
    )
      return;
    rule = claimed;
    let result;
    try {
      result = await this.gateway.perform(this.target(rule, "start"));
    } catch (e) {
      if (this.closed || !this.active(rule)) return;
      if (definiteRejection(e))
        await this.failStart(rule, e, retryableRejection(e));
      else
        this.saveProgress(rule, {
          status: "uncertain",
          detail:
            "开机响应不明确；仅核对实例状态，不会重复提交：" + scrubError(e),
          lastError: scrubError(e),
        });
      return;
    }
    if (this.closed || !this.active(rule)) return;
    // A concurrent observer may record the pending state while the API call
    // is in flight. Merge the acknowledgement into that exact claim, never
    // into a newer retry or a rule manually cancelled in the meantime.
    const latest = this.store.trafficLimit(rule.key);
    if (
      !latest?.pendingStart ||
      latest.revision !== rule.revision ||
      latest.pendingStart.auditId !== auditId ||
      latest.pendingStart.attempt !== rule.pendingStart.attempt
    )
      return;
    rule = latest;
    if (
      !this.saveProgress(rule, {
        pendingStart: {
          ...rule.pendingStart,
          accepted: true,
          operations: operationIds(result),
        },
        status: "starting",
        detail: "已提交自动开机请求，正在确认运行状态",
      })
    )
      return;
    await this.notify(rule, "start", result, auditId, detail, "submitted");
    // Immediate observation is useful when AWS completes quickly and during
    // shutdown. If still pending, the durable intent is recovered next tick.
    await this.observeClaim(rule, "start");
  }
  async observeClaim(rule, action) {
    try {
      const live = await this.instance(rule);
      if (!this.active(rule)) return;
      if (live.arn !== rule.instanceArn) {
        this.pause(rule, "实例身份已变化，请核对后重新保存规则");
        return;
      }
      if (action === "start") await this.confirmStart(rule, live, this.clock());
      else await this.confirmStop(rule, live, this.clock());
    } catch (e) {
      this.checkError(rule, e, this.clock());
    }
  }
  pause(rule, detail) {
    return this.store.pauseTrafficLimit(
      rule.key,
      rule.revision,
      ownership(rule),
      detail,
      new Date(this.clock()).toISOString(),
    );
  }
  checkError(rule, e, now) {
    if (!this.active(rule)) return;
    const detail = scrubError(e);
    if (denied(e) || e.name === "NotFoundException") {
      const paused = this.pause(
        rule,
        "权限、凭证或实例校验失败，规则已暂停；处理后重新保存。 " + detail,
      );
      if (
        !paused ||
        rule.pendingStart ||
        rule.pendingStopAuditId ||
        rule.startAuditId
      )
        return;
    } else if (rule.pendingStart || rule.pendingStop || rule.startAuditId) {
      // A read failure during observation is not evidence of mutation failure.
      if (rule.pendingStart && now - rule.pendingStart.at >= CONFIRM_MS) {
        this.finishStart(
          rule,
          { ...clearRestart, status: "error", detail, lastError: detail },
          "failed",
          "开机状态核对超时；不会重复提交：" + detail,
        );
        return;
      }
      if (rule.pendingStopAuditId && now - rule.pendingStopAt >= CONFIRM_MS) {
        this.finishStop(
          rule,
          { ...clearRestart, status: "paused", detail, lastError: detail },
          "failed",
          "停止状态核对超时；规则已暂停，不会重复提交：" + detail,
        );
        return;
      }
      this.saveProgress(rule, {
        status: "uncertain",
        detail: "核对操作状态失败；不会重复提交：" + detail,
        checkedAt: new Date(now).toISOString(),
        lastError: detail,
      });
      return;
    } else if (
      !this.saveProgress(rule, {
        status: "error",
        detail,
        checkedAt: new Date(now).toISOString(),
      })
    )
      return;
    if (rule.lastError !== detail) {
      this.store.audit({
        account: rule.accountId,
        action: "traffic-auto-stop-check",
        target: rule.id,
        status: "failed",
        detail,
      });
      this.saveProgress(rule, { lastError: detail });
    }
  }
  manualJobPending(rule) {
    const job = this.store.latestInstanceJob(
      rule.accountId,
      rule.region,
      rule.id,
    );
    return (
      job?.status === "pending" &&
      ["launch", "start", "stop", "reboot", "terminate"].includes(job.action)
    );
  }
  async check(rule) {
    if (this.draining || this.closed) return;
    const now = this.clock();
    if (!this.saveProgress(rule, { nextCheckAt: nextRefreshAt(now) })) return;
    try {
      const instance = await this.instance(rule);
      if (!this.active(rule)) return;
      if (instance.arn !== rule.instanceArn) {
        this.pause(rule, "实例身份已变化，请核对后重新保存规则");
        return;
      }
      if (rule.pendingStart)
        return await this.confirmStart(rule, instance, now);
      if (rule.pendingStop) return await this.confirmStop(rule, instance, now);
      if (this.manualJobPending(rule)) return;
      const state = instance.state?.name;
      if (starting(state) && rule.autoStoppedMonth) {
        // A manual start observed before the next reset relinquishes ownership.
        // This includes pending/starting, not just fully running.
        const current = this.store.cancelTrafficRestart(
          rule.key,
          rule.revision,
          ownership(rule),
        );
        if (!current?.enabled || current.status === "paused") return;
        rule = current;
        if (!this.saveProgress(rule, { nextCheckAt: nextRefreshAt(now) }))
          return;
      }
      if (state !== "running") {
        if (
          state === "stopped" &&
          rule.autoStoppedMonth &&
          rule.autoStoppedMonth < billingMonth(now)
        ) {
          // Recheck immediately before claiming a start, including the bound
          // ARN, live state, rule revision, and actual UTC billing boundary.
          const current = await this.instance(rule);
          if (!this.active(rule)) return;
          if (current.arn !== rule.instanceArn) {
            this.pause(rule, "实例身份已变化，请核对后重新保存规则");
            return;
          }
          if (starting(current.state?.name)) {
            this.store.cancelTrafficRestart(
              rule.key,
              rule.revision,
              ownership(rule),
            );
            return;
          }
          if (current.state?.name === "stopped" && !this.manualJobPending(rule))
            await this.submitStart(rule, now);
          return;
        }
        this.saveProgress(rule, {
          status: state === "stopped" ? "stopped" : "waiting",
          detail: "当前实例状态：" + (state || "未知"),
          checkedAt: new Date(now).toISOString(),
        });
        return;
      }
      const window = billingWindow(now);
      if (window.end <= window.start) {
        this.saveProgress(rule, {
          status: "waiting",
          detail: "UTC 月度额度已重置，等待本月流量数据",
          usedBytes: undefined,
          usedPercent: undefined,
          periodStart: undefined,
          metricEnd: undefined,
          checkedAt: new Date(now).toISOString(),
        });
        return;
      }
      const [allowanceBytes, traffic] = await Promise.all([
        this.allowance(rule, instance.bundleId),
        this.gateway.traffic(rule, "month", new Date(now), 0),
      ]);
      if (
        !this.active(rule) ||
        billingMonth(now) !== billingMonth(this.clock())
      )
        return;
      const usedBytes = traffic.totals.combined;
      // The AWS adapter filters points to the requested time window. Validate
      // the returned range as well, so cached/old-month totals cannot re-stop.
      if (
        traffic.warnings?.length ||
        usedBytes === null ||
        !Number.isFinite(usedBytes) ||
        usedBytes < 0 ||
        Date.parse(traffic.start) !== window.start.getTime() ||
        Date.parse(traffic.end) !== window.end.getTime()
      )
        throw error(
          "流量数据不完整或不属于当前 UTC 月份，本次不会自动停止；等待下次检查",
        );
      const usedPercent = (usedBytes / allowanceBytes) * 100;
      if (
        !this.saveProgress(rule, {
          allowanceBytes,
          usedBytes,
          usedPercent,
          periodStart: traffic.start,
          metricEnd: traffic.end,
          checkedAt: new Date(now).toISOString(),
          status: "monitoring",
          detail: "",
          lastError: undefined,
        })
      )
        return;
      if (usedPercent < rule.thresholdPercent) return;
      const current = await this.instance(rule);
      if (
        this.draining ||
        !this.active(rule) ||
        this.manualJobPending(rule) ||
        current.arn !== rule.instanceArn ||
        current.bundleId !== instance.bundleId ||
        current.state?.name !== "running" ||
        billingMonth(now) !== billingMonth(this.clock())
      )
        return;
      const detail = `UTC 本月入站＋出站达到 ${usedPercent.toFixed(2)}%，阈值 ${rule.thresholdPercent}%`;
      const auditId = this.store.beginTrafficStop(
        rule.key,
        rule.revision,
        billingMonth(now),
        detail,
        now,
      );
      if (!auditId) return;
      rule = this.store.trafficLimit(rule.key);
      if (!rule?.pendingStop || rule.pendingStopAuditId !== auditId) return;
      let result;
      try {
        result = await this.gateway.perform(this.target(rule, "stop"));
      } catch (e) {
        if (!this.active(rule)) return;
        const detail = scrubError(e);
        if (definiteRejection(e)) {
          this.finishStop(
            rule,
            {
              status: "paused",
              detail: detail + "；规则已暂停，请核对后重新保存",
              lastError: detail,
            },
            "failed",
            detail,
          );
        } else
          this.saveProgress(rule, {
            status: "uncertain",
            detail: "停止响应不明确；仅核对实例状态，不会重复提交：" + detail,
            lastError: detail,
            stopResponseUncertain: true,
          });
        return;
      }
      if (this.closed || !this.active(rule)) return;
      if (
        !this.saveProgress(rule, {
          stopAccepted: true,
          stopAcceptedAt: this.clock(),
          stopOperations: operationIds(result),
          detail: "达到流量阈值，已提交停止请求；正在确认停止状态",
        })
      )
        return;
      await this.notify(rule, "stop", result, auditId, detail, "submitted");
      await this.observeClaim(rule, "stop");
    } catch (e) {
      this.checkError(rule, e, now);
    }
  }
}
