import { InventoryTable } from "../../components/ui/InventoryTable";
import {
  ChartSkeleton,
  LoadingRegion,
  Skeleton,
} from "../../components/ui/Skeleton";
import ScanNotices from "../../components/ScanNotices";
import { regionLabel, regionNames } from "../../../shared/regions";
import {
  ArrowDownUp,
  ArrowLeftRight,
  ChevronRight,
  Server,
  Gauge,
  Network,
  Play,
  Plus,
  RotateCw,
  ShieldCheck,
  Square,
  TerminalSquare,
  Trash2,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Instance } from "../../../shared/types";
import { usePanel } from "../../app/context";
import { useInstances } from "../../hooks/useInstances";
import { useInstanceUsage } from "../../hooks/useInstanceUsage";
import { instanceKey } from "../../lib/instance-usage";
import { InstanceRate, MonthlyTraffic } from "./UsageCells";
import {
  TableLoading,
  Checkbox,
  Empty,
  Modal,
  PageHeader,
  PendingButton,
  RefreshButton,
  SearchInput,
  State,
  targetOf,
} from "../../components/ui";
import Select from "../../components/ui/Select";
import { ActionMenu } from "../../components/ui/ActionMenu";
import { InventoryTrafficHeading } from "../../components/ui/InventoryTrafficHeading";
import LaunchNetworkStatus from "../launch/LaunchNetworkStatus";
import { useOperationJobs } from "../../hooks/useResourceUpdates";
import { api } from "../../lib/api";
import { whole } from "../../lib/format";
import { memoryLabel } from "../../lib/bundle";
import ActionDialog from "./ActionDialog";
import { actionNames } from "./actions";
import Details from "./Details";
import InstanceAddresses from "./InstanceAddresses";

const Ports = lazy(() => import("../firewall/Ports"));
const Traffic = lazy(() => import("../monitoring/Traffic"));
const TrafficLimit = lazy(() => import("../monitoring/TrafficLimit"));
const SshTerminal = lazy(() => import("../ssh/SshTerminal"));

const EMPTY_INSTANCES: Instance[] = [];
const INSTANCE_COLUMNS = [
  "",
  "实例",
  "状态",
  "规格 / 价格",
  "本月流量",
  "网络",
  "账户 / 区域",
  "操作",
];
const INSTANCE_LOADING_LINES = [1, 1, 1, 3, 3, 3, 2, 1];
const PORT_COLUMNS = ["应用程序", "协议", "端口", "允许来源", "操作"];

type Dialog = {
  kind: "action" | "details" | "ports" | "traffic" | "traffic-limit" | "ssh";
  instance: Instance;
  action?: string;
};

const keyOf = (i: Instance) => `${i.accountId}:${i.region}:${i.id}`;

export default function Instances() {
  const jobs = useOperationJobs();
  const pendingKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const job of jobs) {
      if (job.status !== "pending") continue;
      if (job.targetInstance) {
        keys.add(`${job.accountId}:${job.region}:${job.targetInstance}`);
      }
      for (const item of job.instances) {
        keys.add(`${job.accountId}:${job.region}:${item.name}`);
      }
    }
    return keys;
  }, [jobs]);
  const pending = (i: Instance) => pendingKeys.has(keyOf(i));

  const service = "lightsail";
  const { accounts, accountId, region, toast, navigate, openAccounts } =
    usePanel();
  const {
    data,
    loading,
    refresh: refreshScan,
  } = useInstances({
    accounts,
    accountId,
    region,
  });
  const allItems = data?.items ?? EMPTY_INSTANCES;
  const usage = useInstanceUsage(allItems);
  const refresh = useCallback(() => {
    refreshScan();
    usage.refresh();
  }, [refreshScan, usage.refresh]);

  const [search, setSearch] = useState("");
  const filter = useDeferredValue(search);
  const [status, setStatus] = useState("all");
  const [selected, setSelected] = useState<string[]>([]);
  const [menu, setMenu] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [bulk, setBulk] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);

  const counts = useMemo(() => {
    if (!data) return null;
    let running = 0;
    let stopped = 0;
    for (const i of data.items) {
      if (i.state === "running") running++;
      else if (i.state === "stopped") stopped++;
    }
    return { total: data.items.length, running, stopped };
  }, [data]);

  const items = useMemo(() => {
    const needle = filter.trim().toLocaleLowerCase();
    return allItems.filter((i) => {
      if (status !== "all" && i.state !== status) return false;
      if (!needle) return true;
      return (
        i.name.toLocaleLowerCase().includes(needle) ||
        i.id.toLocaleLowerCase().includes(needle) ||
        (i.publicIp?.toLocaleLowerCase().includes(needle) ?? false) ||
        (i.ipv6?.some((ip) => ip.toLocaleLowerCase().includes(needle)) ??
          false) ||
        i.accountName.toLocaleLowerCase().includes(needle) ||
        i.region.toLocaleLowerCase().includes(needle)
      );
    });
  }, [allItems, status, filter]);

  const selectedSet = useMemo(() => new Set(selected), [selected]);
  const chosen = useMemo(
    () => allItems.filter((i) => selectedSet.has(keyOf(i))),
    [allItems, selectedSet],
  );
  const { allVisibleSelected, someVisibleSelected } = useMemo(() => {
    let matched = 0;
    for (const i of items) {
      if (selectedSet.has(keyOf(i))) matched++;
    }
    return {
      allVisibleSelected: items.length > 0 && matched === items.length,
      someVisibleSelected: matched > 0,
    };
  }, [items, selectedSet]);

  useEffect(() => {
    setSelected([]);
    setMenu(null);
  }, [accountId, region, service]);

  async function run(
    i: Instance,
    action: string,
    confirm = "",
    acceptBundleUpdate = false,
  ) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const r = await api("/instances/action", {
        ...targetOf(i),
        action,
        confirm,
        acceptBundleUpdate,
      });
      toast(r.notice || "操作已提交，正在跟踪实例状态");
      setDialog(null);
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  function command(i: Instance, action: string) {
    if (submitting.current) return;
    if (action === "start") void run(i, action);
    else setDialog({ kind: "action", instance: i, action });
  }

  return (
    <div className="instance-inventory">
      <PageHeader
        title="实例管理"
        icon={Server}
        actions={
          <>
            <RefreshButton onClick={refresh} loading={loading} />
            <button
              type="button"
              className="button primary"
              onClick={() => navigate("/launch")}
            >
              <Plus size={15} aria-hidden="true" />
              创建实例
            </button>
          </>
        }
      >
        <div className="instances-overview">
          <div className="instance-counts" aria-label="实例概况">
            <span>
              <span>实例</span>
              <strong>{counts ? counts.total : "—"}</strong>
            </span>
            <span>
              <span>运行中</span>
              <strong>{counts ? counts.running : "—"}</strong>
            </span>
            <span>
              <span>已停止</span>
              <strong>{counts ? counts.stopped : "—"}</strong>
            </span>
          </div>
        </div>
      </PageHeader>
      <ScanNotices scan={data} />
      <LaunchNetworkStatus />
      <div className="table-panel">
        <div className="toolbar table-toolbar instances-toolbar">
          <div className="toolbar-actions">
            <SearchInput value={search} onChange={setSearch} />
            <Select
              aria-label="实例状态"
              menuClassName="instance-status-menu"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="all">全部状态</option>
              <option value="running">运行中</option>
              <option value="stopped">已停止</option>
              <option value="pending">启动中</option>
              <option value="terminated">已终止</option>
            </Select>
            <label className="inventory-select-all">
              <Checkbox
                bare
                aria-label="选择所有筛选结果"
                indeterminate={someVisibleSelected && !allVisibleSelected}
                checked={allVisibleSelected}
                onChange={(e) =>
                  setSelected(e.target.checked ? items.map(keyOf) : [])
                }
              />
              <span>全选</span>
            </label>
          </div>
          {chosen.length > 0 && (
            <div className="toolbar-actions selection-actions">
              <span className="muted">已选 {chosen.length} 台</span>
              <button
                type="button"
                className="button small"
                onClick={() => setBulk("start")}
              >
                <Play size={14} aria-hidden="true" />
                批量启动
              </button>
              <button
                type="button"
                className="button small"
                onClick={() => setBulk("stop")}
              >
                <Square size={14} aria-hidden="true" />
                批量停止
              </button>
            </div>
          )}
        </div>
        <div className="table-wrap">
          <InventoryTable
            className="instance-table responsive-table inventory-table"
            aria-label="Lightsail 实例"
          >
            <thead>
              <tr>
                <th className="check-cell">
                  <Checkbox
                    aria-label="全选实例"
                    indeterminate={someVisibleSelected && !allVisibleSelected}
                    checked={allVisibleSelected}
                    onChange={(e) =>
                      setSelected(e.target.checked ? items.map(keyOf) : [])
                    }
                  />
                </th>
                <th>实例</th>
                <th>状态</th>
                <th>规格 / 价格</th>
                <th>本月流量</th>
                <th>网络</th>
                <th>账户 / 区域</th>
                <th className="instance-actions-column">操作</th>
              </tr>
            </thead>
            <tbody>
              {loading && !allItems.length && (
                <TableLoading
                  columns={INSTANCE_COLUMNS}
                  lines={INSTANCE_LOADING_LINES}
                />
              )}
              {items.map((i) => {
                const key = keyOf(i);
                const isSelected = selectedSet.has(key);
                const isPending = pending(i);
                const instanceUsage = usage.values[instanceKey(i)];
                return (
                  <tr
                    key={key}
                    className={
                      "resource-row" + (isSelected ? " selected" : "")
                    }
                    data-selected={isSelected || undefined}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setMenu(key);
                    }}
                  >
                    <td className="check-cell" data-column="select">
                      <Checkbox
                        aria-label={"选择 " + i.name}
                        checked={isSelected}
                        onChange={(e) =>
                          setSelected((s) =>
                            e.target.checked
                              ? s.includes(key)
                                ? s
                                : [...s, key]
                              : s.filter((x) => x !== key),
                          )
                        }
                      />
                    </td>
                    <td data-column="instance" data-label="实例">
                      <button
                        type="button"
                        className="instance-name"
                        onClick={() =>
                          setDialog({ kind: "details", instance: i })
                        }
                      >
                        {i.name}
                      </button>
                    </td>
                    <td data-column="status" data-label="状态">
                      <State value={i.state} />
                    </td>
                    <td data-column="spec" data-label="规格 / 价格">
                      <div>{i.instanceType}</div>
                      <div className="subline">
                        {i.cpu === undefined ? "—" : whole(i.cpu)} vCPU ·{" "}
                        {i.memory === undefined ? "—" : memoryLabel(i.memory)}
                      </div>
                      <InstanceRate usage={instanceUsage} />
                    </td>
                    <td data-column="traffic" data-label="本月流量">
                      <button
                        type="button"
                        className="traffic-link"
                        aria-label={`${i.name} 本月流量，查看明细`}
                        onClick={() =>
                          setDialog({ kind: "traffic", instance: i })
                        }
                      >
                        <InventoryTrafficHeading />
                        <MonthlyTraffic usage={instanceUsage} />
                      </button>
                    </td>
                    <td data-column="network" data-label="网络">
                      <InstanceAddresses instance={i} toast={toast} />
                    </td>
                    <td data-column="account" data-label="账户 / 区域">
                      <span>{i.accountName}</span>
                      <div className="subline instance-region">
                        {regionNames[i.region] && (
                          <>
                            <span>{regionNames[i.region]}</span>
                            {" · "}
                          </>
                        )}
                        <span>{i.region}</span>
                      </div>
                    </td>
                    <td data-column="actions" data-label="操作">
                      <div className="row-actions instance-row-actions">
                        <ActionMenu
                          label={i.name}
                          open={menu === key}
                          onOpenChange={(open) => setMenu(open ? key : null)}
                        >
                          <div className="menu-power-actions">
                            <button
                              type="button"
                              role="menuitem"
                              disabled={isPending || i.state !== "stopped"}
                              onClick={() => command(i, "start")}
                            >
                              <Play aria-hidden="true" />
                              <span>启动</span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              disabled={isPending || i.state !== "running"}
                              onClick={() => command(i, "stop")}
                            >
                              <Square aria-hidden="true" />
                              <span>停止</span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              disabled={isPending || i.state !== "running"}
                              onClick={() => command(i, "reboot")}
                            >
                              <RotateCw aria-hidden="true" />
                              <span>重启</span>
                            </button>
                          </div>
                          <hr />
                          <button
                            type="button"
                            role="menuitem"
                            disabled={i.state !== "running"}
                            onClick={() => {
                              setDialog({ kind: "ssh", instance: i });
                            }}
                          >
                            <TerminalSquare aria-hidden="true" />
                            <span>SSH 终端</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            disabled={
                              i.state !== "running" ||
                              isPending ||
                              i.ipAddressType === "ipv6"
                            }
                            onClick={() => command(i, "rotate-ip")}
                          >
                            <ArrowLeftRight aria-hidden="true" />
                            <span>更换公网 IP</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setDialog({ kind: "details", instance: i });
                            }}
                          >
                            <Network aria-hidden="true" />
                            <span>实例详情</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setDialog({ kind: "traffic", instance: i });
                            }}
                          >
                            <ArrowDownUp aria-hidden="true" />
                            <span>流量统计</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setDialog({ kind: "traffic-limit", instance: i });
                            }}
                          >
                            <Gauge aria-hidden="true" />
                            <span>流量保护</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setDialog({ kind: "ports", instance: i });
                            }}
                          >
                            <ShieldCheck aria-hidden="true" />
                            <span>防火墙设置</span>
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            disabled={isPending}
                            onClick={() =>
                              command(
                                i,
                                i.ipv6?.length ||
                                  i.ipAddressType === "ipv6" ||
                                  i.ipAddressType === "dualstack"
                                  ? "disable-ipv6"
                                  : "enable-ipv6",
                              )
                            }
                          >
                            <Network aria-hidden="true" />
                            <span>
                              {i.ipv6?.length ||
                              i.ipAddressType === "ipv6" ||
                              i.ipAddressType === "dualstack"
                                ? "关闭 IPv6"
                                : "启用 IPv6"}
                            </span>
                          </button>
                          <hr />
                          <button
                            type="button"
                            role="menuitem"
                            className="danger-text"
                            disabled={isPending}
                            onClick={() => command(i, "terminate")}
                          >
                            <Trash2 aria-hidden="true" />
                            <span>删除实例</span>
                          </button>
                        </ActionMenu>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </InventoryTable>
          {!loading && !data?.errors.length && items.length === 0 && (
            <Empty
              title={
                !accounts.length
                  ? "尚未连接 AWS 账户"
                  : search || status !== "all"
                    ? "没有匹配的实例"
                    : "暂无实例"
              }
              action={
                <button
                  type="button"
                  className="button"
                  onClick={() =>
                    accounts.length ? navigate("/launch") : openAccounts()
                  }
                >
                  {accounts.length ? "创建实例" : "添加 AWS 账户"}
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              }
            />
          )}
        </div>
      </div>
      {dialog?.kind === "action" && (
        <ActionDialog
          instance={dialog.instance}
          action={dialog.action!}
          busy={busy}
          onClose={() => setDialog(null)}
          onConfirm={(confirm, acceptBundleUpdate) =>
            run(dialog.instance, dialog.action!, confirm, acceptBundleUpdate)
          }
        />
      )}
      {dialog?.kind === "ssh" && (
        <Suspense
          fallback={
            <Modal title="SSH 终端" wide onClose={() => setDialog(null)}>
              <LoadingRegion
                label="正在加载 SSH 终端"
                className="ssh-loading-placeholder"
              >
                <Skeleton />
                <Skeleton />
                <Skeleton />
              </LoadingRegion>
            </Modal>
          }
        >
          <SshTerminal
            instance={dialog.instance}
            onClose={() => setDialog(null)}
          />
        </Suspense>
      )}
      {dialog?.kind === "traffic" && (
        <Modal
          wide
          title="流量统计"
          className="traffic-modal"
          description={
            dialog.instance.name + " · " + regionLabel(dialog.instance.region)
          }
          onClose={() => setDialog(null)}
        >
          <Suspense
            fallback={
              <LoadingRegion label="正在加载流量统计" className="traffic-content">
                <div className="traffic-overview" aria-hidden="true">
                  {[0, 1, 2].map((column) => (
                    <div key={column}>
                      <Skeleton className="skeleton-meta" />
                      <strong>
                        <Skeleton className="skeleton-title" />
                      </strong>
                    </div>
                  ))}
                </div>
                <div className="traffic-range" aria-hidden="true">
                  <Skeleton />
                </div>
                <div className="daily-chart">
                  <ChartSkeleton />
                </div>
              </LoadingRegion>
            }
          >
            <Traffic instance={dialog.instance} />
          </Suspense>
        </Modal>
      )}
      {dialog?.kind === "traffic-limit" && (
        <Suspense
          fallback={
            <Modal
              title="流量保护"
              className="traffic-limit-modal"
              description={
                dialog.instance.name +
                " · " +
                regionLabel(dialog.instance.region)
              }
              onClose={() => setDialog(null)}
            >
              <LoadingRegion
                label="正在加载流量保护设置"
                className="traffic-limit-placeholder"
              >
                <div className="traffic-limit-usage" aria-hidden="true">
                  <Skeleton className="skeleton-title" />
                  <Skeleton className="skeleton-track" />
                </div>
                <div className="input-placeholder" aria-hidden="true">
                  <span className="table-placeholder" />
                </div>
              </LoadingRegion>
            </Modal>
          }
        >
          <TrafficLimit
            instance={dialog.instance}
            initialUsage={usage.values[instanceKey(dialog.instance)]}
            onClose={() => setDialog(null)}
          />
        </Suspense>
      )}
      {dialog?.kind === "details" && (
        <Details instance={dialog.instance} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === "ports" && (
        <Modal
          wide
          title="防火墙设置"
          className="firewall-modal"
          description={dialog.instance.name}
          onClose={() => setDialog(null)}
        >
          <Suspense
            fallback={
              <LoadingRegion label="正在加载防火墙设置" className="ports-content">
                <div className="table-wrap firewall-table">
                  <table className="responsive-table">
                    <thead>
                      <tr>
                        {PORT_COLUMNS.map((name) => (
                          <th key={name}>{name}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      <TableLoading columns={PORT_COLUMNS} announce={false} />
                    </tbody>
                  </table>
                </div>
              </LoadingRegion>
            }
          >
            <Ports instance={dialog.instance} />
          </Suspense>
        </Modal>
      )}
      {bulk && (
        <Modal
          title={`批量${actionNames[bulk]}`}
          description={`将对已选 ${chosen.length} 台实例提交操作。`}
          busy={busy}
          onClose={() => setBulk(null)}
        >
          <p className="muted">{chosen.map((i) => i.name).join("、")}</p>
          <div className="modal-actions">
            <button
              type="button"
              className="button"
              disabled={busy}
              onClick={() => setBulk(null)}
            >
              取消
            </button>
            <PendingButton
              className="button primary"
              busy={busy}
              pendingLabel="正在提交…"
              onClick={async () => {
                if (submitting.current) return;
                submitting.current = true;
                setBusy(true);
                let success = 0;
                const failures: string[] = [];
                for (const i of chosen) {
                  try {
                    await api("/instances/action", {
                      ...targetOf(i),
                      action: bulk,
                    });
                    success++;
                  } catch (e) {
                    failures.push(i.name + ": " + (e as Error).message);
                  }
                }
                toast(
                  `已提交 ${success} 台${failures.length ? "，失败 " + failures.length + " 台" : ""}`,
                  failures.length ? "error" : "success",
                );
                if (failures.length) toast(failures.join("；"), "error");
                submitting.current = false;
                setBusy(false);
                setBulk(null);
                setSelected([]);
              }}
            >
              确认{actionNames[bulk]}
            </PendingButton>
          </div>
        </Modal>
      )}
    </div>
  );
}
