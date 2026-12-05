import { FileText, Trash2 } from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { auditActionLabel } from "../../../shared/audit-actions";
import type { AuditPage } from "../../../shared/types";
import { useApi, usePanel } from "../../app/context";
import {
  Empty,
  ErrorBox,
  Modal,
  PageHeader,
  Pagination,
  PendingButton,
  RefreshButton,
  SearchInput,
  TableLoading,
} from "../../components/ui";
import { api } from "../../lib/api";

const AUDIT_COLUMNS = ["时间", "操作", "目标资源", "结果", "详情"];

export default function Audit() {
  const { toast } = usePanel();
  const [page, setPage] = useState(0);
  const [search, setSearch] = useState("");
  const filter = useDeferredValue(search);
  const { data, error, loading, refresh } = useApi<AuditPage>(
    "/audit?page=" + page,
  );
  const pages = data ? Math.max(1, Math.ceil(data.total / data.size)) : 1;
  const lastPage = pages - 1;
  const [confirm, setConfirm] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState("");

  useEffect(() => {
    if (!data) return;
    if (page > lastPage) setPage(lastPage);
  }, [data, page, lastPage]);

  const items = useMemo(() => {
    const rows = data?.items ?? [];
    const needle = filter.trim().toLocaleLowerCase();
    if (!needle) return rows;
    return rows.filter((x) => {
      const label = auditActionLabel(x.action).toLocaleLowerCase();
      return (
        label.includes(needle) ||
        x.action.toLocaleLowerCase().includes(needle) ||
        (x.target?.toLocaleLowerCase().includes(needle) ?? false) ||
        (x.detail?.toLocaleLowerCase().includes(needle) ?? false)
      );
    });
  }, [data?.items, filter]);

  async function clear() {
    if (clearing) return;
    setClearing(true);
    try {
      const { deleted } = await api<{ deleted: number }>(
        "/audit",
        undefined,
        "DELETE",
      );
      if (page === 0) refresh();
      else setPage(0);
      setSearch("");
      setConfirm(false);
      toast(`已清空 ${deleted} 条操作日志`);
    } catch (e) {
      setClearError((e as Error).message);
    } finally {
      setClearing(false);
    }
  }

  return (
    <>
      <PageHeader
        title="操作日志"
        icon={FileText}
        actions={
          <>
            <RefreshButton loading={loading} onClick={refresh} />
            <button
              type="button"
              className="button danger-text"
              disabled={loading || clearing || !data?.total}
              onClick={() => {
                setClearError("");
                setConfirm(true);
              }}
            >
              <Trash2 size={15} aria-hidden="true" />
              清空日志
            </button>
          </>
        }
      />
      {error && <ErrorBox message={error} retry={refresh} />}
      <section className="table-panel">
        <div className="toolbar table-toolbar">
          <SearchInput
            value={search}
            onChange={setSearch}
            ariaLabel="筛选本页"
            placeholder="筛选本页操作、目标、详情…"
          />
        </div>
        <div className="table-wrap">
          <table className="responsive-table audit-table">
            <thead>
              <tr>
                <th>时间</th>
                <th>操作</th>
                <th>目标资源</th>
                <th>结果</th>
                <th>详情</th>
              </tr>
            </thead>
            <tbody>
              {loading && !data && <TableLoading columns={AUDIT_COLUMNS} />}
              {items.map((x) => (
                <tr className="resource-row" key={x.id}>
                  <td data-label="时间">
                    {new Date(x.at).toLocaleString("zh-CN")}
                  </td>
                  <td data-label="操作">{auditActionLabel(x.action)}</td>
                  <td data-label="目标资源">{x.target || "—"}</td>
                  <td data-label="结果">
                    <span
                      className={
                        "state " +
                        (x.status === "success"
                          ? "green"
                          : x.status === "submitted"
                            ? ""
                            : "red")
                      }
                    >
                      {x.status === "success"
                        ? "成功"
                        : x.status === "submitted"
                          ? "处理中"
                          : "失败"}
                    </span>
                  </td>
                  <td data-label="详情" className="detail-cell">
                    {x.detail || "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!loading && !error && data && !items.length && (
            <Empty
              title={search.trim() ? "本页没有匹配的操作记录" : "暂无操作记录"}
            />
          )}
        </div>
        {data && data.total > 0 && (
          <Pagination
            page={data.page}
            pages={pages}
            total={data.total}
            onChange={setPage}
          />
        )}
      </section>
      {confirm && (
        <Modal
          title="清空操作日志"
          busy={clearing}
          onClose={() => setConfirm(false)}
        >
          <p>清空全部已存储的操作日志，包括未显示的记录。删除后不可恢复。</p>
          {clearError && <ErrorBox message={clearError} />}
          <div className="modal-actions">
            <button
              type="button"
              className="button"
              disabled={clearing}
              onClick={() => setConfirm(false)}
            >
              取消
            </button>
            <PendingButton
              className="button danger"
              busy={clearing}
              pendingLabel="正在清空日志…"
              onClick={clear}
            >
              确认清空
            </PendingButton>
          </div>
        </Modal>
      )}
    </>
  );
}
