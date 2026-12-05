import {
  Children,
  isValidElement,
  useSyncExternalStore,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  type MouseEventHandler,
} from "react";
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardAction,
  CardContent,
  CardFooter,
} from "./ShadcnCard";
import { InventorySkeleton, LoadingRegion } from "./Skeleton";

const query = "(max-width: 900px)";
const subscribe = (notify: () => void) => {
  const media = matchMedia(query);
  media.addEventListener("change", notify);
  return () => media.removeEventListener("change", notify);
};

type Cell = ReactElement<{
  children?: ReactNode;
  "data-label"?: string;
  "data-column"?: string;
}>;
type Row = ReactElement<{
  children?: ReactNode;
  className?: string;
  "data-selected"?: boolean;
  onContextMenu?: MouseEventHandler<HTMLTableRowElement>;
}>;

const PRIMARY_COLUMNS = new Set([
  "select",
  "instance",
  "status",
  "traffic",
  "actions",
]);
const PRIMARY_LABELS = new Set(["实例", "状态", "本月流量", "操作"]);

// Network identifiers get their own line; compact metadata follows in two columns.
const FIELD_RANK = new Map<string, number>([
  ["public-ip", 0],
  ["公网 IP", 0],
  ["network", 1],
  ["网络", 1],
  ["spec", 2],
  ["规格 / 价格", 2],
  ["account", 3],
  ["账户 / 区域", 3],
  ["keepalive", 4],
  ["保活", 4],
  ["cost", 5],
  ["本月费用", 5],
  ["traffic-limit", 6],
  ["流量保护", 6],
  ["schedule", 7],
  ["定时关机", 7],
]);

function fieldRank(item: Cell) {
  const col = item.props["data-column"];
  if (col !== undefined && FIELD_RANK.has(col)) return FIELD_RANK.get(col)!;
  const label = item.props["data-label"];
  if (label !== undefined && FIELD_RANK.has(label))
    return FIELD_RANK.get(label)!;
  return 99;
}

/** Keep one set of data, selections and actions for the desktop table and mobile Card view. */
export function InventoryTable({
  children,
  ...props
}: ComponentProps<"table">) {
  const mobile = useSyncExternalStore(
    subscribe,
    () => matchMedia(query).matches,
    () => false,
  );
  if (!mobile) return <table {...props}>{children}</table>;
  const body = Children.toArray(children).find(
    (node) => isValidElement(node) && node.type === "tbody",
  ) as ReactElement<{ children?: ReactNode }> | undefined;
  const rows = Children.toArray(body?.props.children);
  return (
    <div
      className="inventory-cards"
      role="list"
      aria-label={props["aria-label"]}
    >
      {rows.map((node, index) => {
        if (!isValidElement(node) || node.type !== "tr")
          return (
            <Card key={index} size="sm">
              <CardContent>
                <LoadingRegion label="正在加载实例">
                  <InventorySkeleton />
                </LoadingRegion>
              </CardContent>
            </Card>
          );
        const row = node as Row;
        const byColumn = new Map<string, Cell>();
        const byLabel = new Map<string, Cell>();
        const fields: Cell[] = [];
        let firstCell: Cell | undefined;
        Children.forEach(row.props.children, (child) => {
          if (!isValidElement(child) || child.type !== "td") return;
          const cell = child as Cell;
          if (!firstCell) firstCell = cell;
          const col = cell.props["data-column"];
          const label = cell.props["data-label"];
          if (col) byColumn.set(col, cell);
          if (label) byLabel.set(label, cell);
          if (
            label &&
            !(col && PRIMARY_COLUMNS.has(col)) &&
            !PRIMARY_LABELS.has(label)
          ) {
            fields.push(cell);
          }
        });
        const selectCell = byColumn.get("select") ?? firstCell;
        const instanceCell = byColumn.get("instance") ?? byLabel.get("实例");
        const statusCell = byColumn.get("status") ?? byLabel.get("状态");
        const trafficCell = byColumn.get("traffic") ?? byLabel.get("本月流量");
        const actionsCell = byColumn.get("actions") ?? byLabel.get("操作");
        const title = Children.toArray(instanceCell?.props.children);
        const selected =
          row.props["data-selected"] ||
          row.props.className?.split(" ").includes("selected");
        fields.sort((a, b) => fieldRank(a) - fieldRank(b));
        return (
          <Card
            key={row.key || index}
            size="sm"
            role="listitem"
            data-selected={selected || undefined}
            onContextMenu={
              row.props
                .onContextMenu as unknown as MouseEventHandler<HTMLDivElement>
            }
          >
            <CardHeader>
              <CardTitle>{title[0]}</CardTitle>
              {title.length > 1 && (
                <CardDescription>{title.slice(1)}</CardDescription>
              )}
              <CardAction>
                <div className="inventory-card-actions">
                  {statusCell?.props.children}
                  {selectCell?.props.children}
                </div>
              </CardAction>
            </CardHeader>
            <CardContent>
              <div className="inventory-card-traffic">
                {trafficCell?.props.children}
              </div>
              <dl className="inventory-card-fields">
                {fields.map((item) => (
                  <div
                    key={item.props["data-column"] || item.props["data-label"]}
                    data-field={item.props["data-label"]}
                  >
                    <dt>{item.props["data-label"]}</dt>
                    <dd>{item.props.children}</dd>
                  </div>
                ))}
              </dl>
            </CardContent>
            <CardFooter className="justify-end">
              {actionsCell?.props.children}
            </CardFooter>
          </Card>
        );
      })}
    </div>
  );
}
