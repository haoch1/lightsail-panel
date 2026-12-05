import type { LucideIcon } from "lucide-react";
import { Card } from "./Card";
import { PageHeader } from "./PageHeader";
import {
  ChartSkeleton,
  InventorySkeleton,
  LoadingRegion,
  Skeleton,
} from "./Skeleton";
import { TableLoading } from "./TableLoading";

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
const STATIC_IP_COLUMNS = [
  "名称",
  "公网 IP",
  "绑定实例",
  "账户 / 区域",
  "状态",
  "操作",
];
const FIREWALL_COLUMNS = ["应用程序", "协议", "端口", "允许来源", "操作"];
const AUDIT_COLUMNS = ["时间", "操作", "目标资源", "结果", "详情"];

export function FormSkeleton() {
  return (
    <div className="form-grid" aria-hidden="true">
      {[0, 1, 2, 3].map((field) => (
        <div className="skeleton-form-field" key={field}>
          <Skeleton className="skeleton-meta" />
          <Skeleton className="skeleton-input" />
        </div>
      ))}
    </div>
  );
}

export default function PageLoading({
  path,
  title,
  icon,
}: {
  path: string;
  title: string;
  icon: LucideIcon;
}) {
  if (path === "/instances") {
    return (
      <LoadingRegion
        label={"正在加载" + title}
        className="page-skeleton instance-inventory instances-loading"
      >
        <PageHeader
          title={title}
          icon={icon}
          actions={
            <>
              <Skeleton className="skeleton-button" />
              <Skeleton className="skeleton-button" />
            </>
          }
        >
          <div className="instances-overview">
            <div className="instance-counts" aria-label="实例概况">
              {["实例", "运行中", "已停止"].map((label) => (
                <span key={label}>
                  <span>{label}</span>
                  <strong>
                    <Skeleton className="skeleton-count" />
                  </strong>
                </span>
              ))}
            </div>
          </div>
        </PageHeader>
        <div className="table-panel">
          <div
            className="toolbar table-toolbar instances-toolbar"
            aria-hidden="true"
          >
            <Skeleton className="skeleton-input skeleton-search" />
            <Skeleton className="skeleton-input skeleton-filter" />
          </div>
          <div className="table-wrap loading-desktop-inventory">
            <table className="instance-table responsive-table inventory-table">
              <thead>
                <tr>
                  {INSTANCE_COLUMNS.map((name, index) => (
                    <th key={index} className={name ? undefined : "check-cell"}>
                      {name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[0, 1, 2].map((row) => (
                  <TableLoading
                    key={row}
                    columns={INSTANCE_COLUMNS}
                    announce={false}
                  />
                ))}
              </tbody>
            </table>
          </div>
          <div className="loading-mobile-inventory">
            <InventorySkeleton />
            <InventorySkeleton />
          </div>
        </div>
      </LoadingRegion>
    );
  }

  if (path === "/ips") {
    return (
      <LoadingRegion label={"正在加载" + title} className="page-skeleton">
        <PageHeader
          title={title}
          icon={icon}
          actions={
            <>
              <Skeleton className="skeleton-button" />
              <Skeleton className="skeleton-button" />
            </>
          }
        />
        <div className="table-wrap">
          <table className="responsive-table static-ip-table">
            <thead>
              <tr>
                {STATIC_IP_COLUMNS.map((name) => (
                  <th key={name}>{name}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {[0, 1, 2].map((row) => (
                <TableLoading
                  key={row}
                  columns={STATIC_IP_COLUMNS}
                  lines={2}
                  announce={false}
                />
              ))}
            </tbody>
          </table>
        </div>
      </LoadingRegion>
    );
  }

  if (path === "/firewall") {
    return (
      <LoadingRegion label={"正在加载" + title} className="page-skeleton">
        <PageHeader title={title} icon={icon} />
        <section className="resource-picker" aria-hidden="true">
          <div className="field">
            <label>实例</label>
            <Skeleton className="skeleton-input skeleton-picker" />
          </div>
        </section>
        <div className="ports-content">
          <div className="toolbar" aria-hidden="true">
            <div className="toolbar-actions">
              <Skeleton className="skeleton-button" />
              <Skeleton className="skeleton-button" />
            </div>
          </div>
          <div className="table-wrap firewall-table">
            <table className="responsive-table">
              <thead>
                <tr>
                  {FIREWALL_COLUMNS.map((name) => (
                    <th key={name}>{name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[0, 1, 2].map((row) => (
                  <TableLoading
                    key={row}
                    columns={FIREWALL_COLUMNS}
                    announce={false}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </LoadingRegion>
    );
  }

  if (path === "/traffic") {
    return (
      <LoadingRegion label={"正在加载" + title} className="page-skeleton">
        <PageHeader title={title} icon={icon} />
        <section className="resource-picker" aria-hidden="true">
          <div className="field">
            <label>实例</label>
            <Skeleton className="skeleton-input skeleton-picker" />
          </div>
        </section>
        <div className="traffic-content" aria-hidden="true">
          <div className="toolbar traffic-toolbar">
            <Skeleton className="skeleton-input skeleton-segment" />
            <Skeleton className="skeleton-button" />
          </div>
          <div className="traffic-overview">
            {[0, 1, 2].map((column) => (
              <div key={column}>
                <Skeleton className="skeleton-meta" />
                <strong>
                  <Skeleton className="skeleton-title" />
                </strong>
              </div>
            ))}
          </div>
          <div className="traffic-range">
            <Skeleton className="skeleton-range" />
          </div>
          <div className="daily-chart">
            <ChartSkeleton />
          </div>
        </div>
      </LoadingRegion>
    );
  }

  if (path === "/audit") {
    return (
      <LoadingRegion label={"正在加载" + title} className="page-skeleton">
        <PageHeader
          title={title}
          icon={icon}
          actions={
            <>
              <Skeleton className="skeleton-button" />
              <Skeleton className="skeleton-button" />
            </>
          }
        />
        <section className="table-panel">
          <div className="toolbar table-toolbar" aria-hidden="true">
            <Skeleton className="skeleton-input skeleton-search" />
          </div>
          <div className="table-wrap">
            <table className="responsive-table audit-table">
              <thead>
                <tr>
                  {AUDIT_COLUMNS.map((name) => (
                    <th key={name}>{name}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {[0, 1, 2].map((row) => (
                  <TableLoading
                    key={row}
                    columns={AUDIT_COLUMNS}
                    announce={false}
                  />
                ))}
              </tbody>
            </table>
          </div>
          <div className="pagination" aria-hidden="true">
            <div className="pagination-info">
              <Skeleton className="skeleton-meta" />
            </div>
            <div className="pagination-controls">
              <Skeleton className="skeleton-button" />
            </div>
          </div>
        </section>
      </LoadingRegion>
    );
  }

  if (path === "/settings") {
    return (
      <LoadingRegion
        label={"正在加载" + title}
        className="page-skeleton settings-page"
      >
        <PageHeader title={title} icon={icon} />
        <Card title="AWS 账户">
          <FormSkeleton />
        </Card>
        <Card title="Telegram 通知">
          <FormSkeleton />
        </Card>
      </LoadingRegion>
    );
  }

  return (
    <LoadingRegion label={"正在加载" + title} className="page-skeleton">
      <PageHeader
        title={title}
        icon={icon}
        actions={<Skeleton className="skeleton-button" />}
      />
      <section className="form-panel">
        <FormSkeleton />
      </section>
      <section className="form-panel">
        <FormSkeleton />
      </section>
    </LoadingRegion>
  );
}
