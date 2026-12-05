import { Form } from "../../components/ui/Form";
import { compareImages } from "../../../shared/images";
import { regionLabel } from "../../../shared/regions";
import { CirclePlus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Catalog, PortInfo } from "../../../shared/types";
import { useApi, usePanel } from "../../app/context";
import {
  Empty,
  ErrorBox,
  Field,
  Modal,
  PageHeader,
  PendingButton,
  RefreshButton,
} from "../../components/ui";
import Select from "../../components/ui/Select";
import { ControlSkeleton } from "../../components/ui/Skeleton";
import { api, query } from "../../lib/api";
import { bundleLabel, isGeneralBundle } from "../../lib/bundle";
import BundlePicker from "./BundlePicker";
import { creationRegionError } from "../../lib/region-access";
import { DefaultKeyDownload } from "../ssh/SshKey";
import { defaultStartupScript } from "./default-script";
import LaunchNetworkOptions from "./LaunchNetworkOptions";
import { ignoreAutofill } from "../../lib/input-autofill";
export default function Launch() {
  const panel = usePanel();
  const [accountId, setAccount] = useState(
    panel.accountId === "all" ? panel.accounts[0]?.id || "" : panel.accountId,
  );
  const [region, setRegion] = useState(panel.regions[0]?.id || "ap-east-1");
  const catalog = useApi<Catalog>(
    accountId
      ? "/catalog?" + query({ accountId, region, service: "lightsail" })
      : null,
  );
  const [chosenImage, setImage] = useState(""),
    [chosenType, setType] = useState("");
  const [name, setName] = useState("my-lightsail"),
    [count, setCount] = useState("1"),
    [userData, setUserData] = useState(defaultStartupScript);
  const [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [network, setNetwork] = useState("dualstack");
  const [firewall, setFirewall] = useState<PortInfo[] | undefined>();
  const [allocateStaticIp, setAllocateStaticIp] = useState(false);
  const priorNetwork = useRef(network);
  useEffect(() => {
    if (priorNetwork.current !== network) {
      setFirewall((rules) => (rules === undefined ? undefined : []));
      if (network === "ipv6") setAllocateStaticIp(false);
      priorNetwork.current = network;
    }
  }, [network]);
  const [chosenZone, setZone] = useState("");
  const zones = catalog.data?.zones || [];
  const loadingCatalog = catalog.loading && !catalog.data;
  const zone = zones.includes(chosenZone) ? chosenZone : zones[0] || "";
  const submission = useRef({ fingerprint: "", token: crypto.randomUUID() });
  const submitting = useRef(false);
  useEffect(() => {
    if (panel.accountId !== "all") setAccount(panel.accountId);
    else if (!accountId && panel.accounts[0]) {
      setAccount(panel.accounts[0].id);
    }
  }, [panel.accountId, panel.accounts.length]);
  const images = useMemo(
    () => [...(catalog.data?.images || [])].sort(compareImages),
    [catalog.data?.images],
  );
  const selectedImage = useMemo(
    () => images.find((x) => x.id === chosenImage) || images[0],
    [images, chosenImage],
  );
  const imageId = selectedImage?.id || "";
  const platform = selectedImage?.platform;
  const minPower = selectedImage?.minPower;
  const types = useMemo(
    () =>
      catalog.data?.types.filter(
        (x) =>
          isGeneralBundle(x) &&
          (!platform || !x.platforms?.length || x.platforms.includes(platform)) &&
          (!minPower || !x.power || x.power >= minPower) &&
          (network === "ipv6" ? x.ipv4 === false : x.ipv4 !== false),
      ) || [],
    [catalog.data?.types, platform, minPower, network],
  );
  const selectedBundle = useMemo(
    () => types.find((x) => x.id === chosenType) || types[0],
    [types, chosenType],
  );
  const instanceType = selectedBundle?.id || "";
  const body = {
    accountId,
    region,
    service: "lightsail",
    imageId,
    instanceType,
    name,
    count: Number(count),
    userData,
    ipAddressType: network,
    zone,
    firewall,
    allocateStaticIp,
  };
  async function create() {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    const fingerprint = JSON.stringify(body);
    if (submission.current.fingerprint !== fingerprint)
      submission.current = { fingerprint, token: crypto.randomUUID() };
    try {
      const result = await api("/launch", {
        ...body,
        token: submission.current.token,
      });
      panel.toast(
        result.notice ||
          (panel.demo ? "演示实例已添加" : "Lightsail 创建请求已提交"),
      );
      panel.navigate("/instances");
    } catch (e) {
      setError(creationRegionError(region, (e as Error).message));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="launch-page">
      <PageHeader
        title="创建 Lightsail 实例"
        icon={CirclePlus}
        actions={
          <RefreshButton
            loading={catalog.loading}
            onClick={catalog.refresh}
            text="刷新目录"
          />
        }
      />
      {!panel.accounts.length ? (
        <Empty
          title="先添加 AWS 账户"
          action={
            <button className="button primary" onClick={panel.openAccounts}>
              添加账户
            </button>
          }
        />
      ) : (
        <Form
          onSubmit={(e) => {
            e.preventDefault();
            if (firewall && !firewall.length) {
              setError("请添加至少一条防火墙规则，或取消创建后设置防火墙");
              return;
            }
            if (userData.includes("root:你的密码")) {
              setError(
                "请将启动脚本中的“你的密码”替换为自己的密码，或清空脚本。",
              );
              return;
            }
            setError("");
            setConfirm(true);
          }}
        >
          <section className="form-panel">
            <h2>账户与区域</h2>
            <div className="form-grid">
              <Field label="AWS 账户">
                <Select
                  searchable
                  aria-label="创建账户"
                  value={accountId}
                  required
                  onChange={(e) => {
                    setAccount(e.target.value);
                    setZone("");
                  }}
                >
                  {panel.accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name} · {a.awsAccountId}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="区域">
                <Select
                  searchable
                  aria-label="创建区域"
                  openFromStart
                  value={region}
                  onChange={(e) => {
                    setRegion(e.target.value);
                    setZone("");
                  }}
                >
                  {panel.regions.map((r) => (
                    <option key={r.id} value={r.id}>
                      {regionLabel(r.id)}
                    </option>
                  ))}
                  {!panel.regions.some((r) => r.id === region) && (
                    <option value={region}>{regionLabel(region)}</option>
                  )}
                </Select>
              </Field>
              <Field label="可用区">
                {loadingCatalog ? (
                  <ControlSkeleton label="正在读取可用区" />
                ) : (
                  <Select
                    searchable
                    aria-label="可用区"
                    required
                    value={zone}
                    disabled={!zones.length}
                    onChange={(e) => setZone(e.target.value)}
                  >
                    {!zones.length && <option value="">暂无可用区</option>}
                    {zones.map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
            </div>
          </section>
          {catalog.error && (
            <ErrorBox
              message={creationRegionError(region, catalog.error)}
              retry={catalog.refresh}
            />
          )}{" "}
          {catalog.data?.warnings?.map((w) => (
            <div className="notice" key={w}>
              {w}
            </div>
          ))}
          <section className="form-panel">
            <h2>系统与套餐</h2>
            <fieldset className="network-options">
              <legend>选择网络类型</legend>
              <label className="network-option">
                <input
                  {...ignoreAutofill}
                  type="radio"
                  className="square-choice"
                  name="network-type"
                  value="dualstack"
                  checked={network === "dualstack"}
                  onChange={() => setNetwork("dualstack")}
                />
                <span>
                  <span className="network-title">双堆栈（IPv4 + IPv6）</span>
                </span>
              </label>
              <label className="network-option">
                <input
                  {...ignoreAutofill}
                  type="radio"
                  className="square-choice"
                  name="network-type"
                  value="ipv6"
                  checked={network === "ipv6"}
                  onChange={() => setNetwork("ipv6")}
                />
                <span>
                  <span className="network-title">仅限 IPv6</span>
                </span>
              </label>
            </fieldset>
            <Field label="系统镜像">
              {loadingCatalog ? (
                <ControlSkeleton label="正在读取系统镜像" />
              ) : (
                <Select
                  searchable
                  aria-label="系统镜像"
                  required
                  value={imageId}
                  disabled={!catalog.data}
                  onChange={(e) => setImage(e.target.value)}
                >
                  <option value="" disabled>
                    选择系统镜像
                  </option>
                  {images.map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.name}
                      {i.version && !i.name.includes(i.version)
                        ? " · " + i.version
                        : ""}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="实例套餐">
              <BundlePicker
                bundles={types}
                value={instanceType}
                loading={catalog.loading && !catalog.data}
                onChange={setType}
              />
            </Field>
          </section>
          <section className="form-panel">
            <h2>基本配置</h2>
            <div className="form-grid">
              <Field label="实例名称">
                <input
                  aria-label="实例名称"
                  title="2–63 位字母、数字、下划线或短横线"
                  required
                  minLength={2}
                  maxLength={63}
                  pattern={"[a-zA-Z0-9_][a-zA-Z0-9_\\-]*[a-zA-Z0-9_]"}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </Field>
              <Field
                label="实例数量"
                help={
                  Number(count) > 1 ? "名称自动添加 -1、-2 等后缀。" : undefined
                }
              >
                <input
                  aria-label="实例数量"
                  type="number"
                  required
                  min={1}
                  max={20}
                  value={count}
                  onChange={(e) => setCount(e.target.value)}
                />
              </Field>
            </div>
          </section>
          <LaunchNetworkOptions
            network={network}
            firewall={firewall}
            setFirewall={setFirewall}
            allocateStaticIp={allocateStaticIp}
            setAllocateStaticIp={setAllocateStaticIp}
          />
          <section className="form-panel">
            <h2>默认 SSH 密钥</h2>
            <DefaultKeyDownload
              key={accountId + region}
              accountId={accountId}
              region={region}
            />
          </section>
          <section className="form-panel">
            <div className="section-heading">
              <h2>启动脚本</h2>
              <button
                type="button"
                className="text-link"
                onClick={() => setUserData(defaultStartupScript)}
              >
                恢复默认模板
              </button>
            </div>
            <Field
              label="首次启动时执行（可选）"
              help={
                userData.includes("你的密码")
                  ? "模板启用 root 密码登录，请替换“你的密码”。"
                  : undefined
              }
            >
              <textarea
                aria-label="启动脚本"
                className="code-input startup-script"
                value={userData}
                maxLength={16000}
                rows={7}
                placeholder={"#!/bin/bash\n"}
                onChange={(e) => setUserData(e.target.value)}
              />
            </Field>
            {/centos/i.test(imageId) && (
              <div className="notice script-note">
                <span>
                  CentOS 通常使用 sshd 服务，请把最后一行的 restart ssh 改为
                  restart sshd。
                </span>
                <button
                  type="button"
                  className="button small"
                  onClick={() =>
                    setUserData((s) =>
                      s.replace(
                        /systemctl restart ssh\b/g,
                        "systemctl restart sshd",
                      ),
                    )
                  }
                >
                  适配 CentOS
                </button>
              </div>
            )}
          </section>
          {error && !confirm && <ErrorBox message={error} />}
          <div className="launch-footer">
            <span className="muted">创建实例将按 Lightsail 套餐计费。</span>
            <button
              className="button primary"
              disabled={
                busy ||
                catalog.loading ||
                !!catalog.error ||
                !selectedImage ||
                !zone ||
                (!!firewall && !firewall.length) ||
                !types.some((type) => type.id === instanceType)
              }
            >
              检查并创建
            </button>
          </div>
        </Form>
      )}
      {confirm && (
        <Modal
          title="确认创建 Lightsail 实例"
          busy={busy}
          onClose={() => setConfirm(false)}
        >
          <dl className="details">
            <div>
              <dt>名称 / 数量</dt>
              <dd>
                {name} · {count} 台
              </dd>
            </div>
            <div>
              <dt>区域</dt>
              <dd>{regionLabel(region)}</dd>
            </div>
            <div>
              <dt>系统</dt>
              <dd>{selectedImage?.name}</dd>
            </div>
            <div>
              <dt>可用区</dt>
              <dd>{zone}</dd>
            </div>
            <div>
              <dt>套餐</dt>
              <dd>{selectedBundle ? bundleLabel(selectedBundle) : "—"}</dd>
            </div>
            <div>
              <dt>网络</dt>
              <dd>
                {network === "dualstack"
                  ? "IPv4 + IPv6"
                  : network === "ipv6"
                    ? "仅 IPv6"
                    : "仅 IPv4"}
              </dd>
            </div>
            <div>
              <dt>SSH 密钥</dt>
              <dd>Lightsail 默认密钥</dd>
            </div>
            <div>
              <dt>防火墙</dt>
              <dd>
                {firewall
                  ? firewall
                      .map(
                        (rule) =>
                          `${rule.protocol.toUpperCase()} ${rule.fromPort === rule.toPort ? rule.fromPort : `${rule.fromPort}–${rule.toPort}`} · ${[...(rule.cidrs || []), ...(rule.ipv6Cidrs || [])].join(", ")}`,
                      )
                      .map((label, i) => <div key={i}>{label}</div>)
                  : "AWS 默认规则"}
              </dd>
            </div>
            <div>
              <dt>静态 IP</dt>
              <dd>
                {allocateStaticIp
                  ? `自动分配并绑定 ${count} 个静态 IPv4`
                  : "不分配"}
              </dd>
            </div>
            <div>
              <dt>启动脚本</dt>
              <dd>{userData.trim() ? "已配置，首次启动时执行" : "未配置"}</dd>
            </div>
          </dl>
          {error && <ErrorBox message={error} />}
          <div className="modal-actions">
            <button
              className="button"
              onClick={() => setConfirm(false)}
              disabled={busy}
            >
              取消
            </button>
            <PendingButton
              busy={busy}
              pendingLabel="正在创建…"
              onClick={create}
            >
              确认创建
            </PendingButton>
          </div>
        </Modal>
      )}
    </div>
  );
}
