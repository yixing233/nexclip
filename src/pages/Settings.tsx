import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import {
  Layout, Menu, Switch, Input, InputNumber, Select, Button, Tooltip,
  Popconfirm, Checkbox, App as AntApp, Typography, Tag, Card, Modal, Progress,
} from "antd";
import { DownOutlined } from "@ant-design/icons";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Icon } from "../icons";
import {
  settingsGet, settingsSet, historyStats, historyClear, openInExplorer,
  appInfo, formatBytes, devicesCached, lastSeenText,
  syncGetState, syncPairCreate, syncPairConfirm, syncTestConnection,
  syncRemoveDevice, syncRenameDevice, syncDevicesRefresh, syncPairRevoke,
  listUserProcesses, pickFolder,
  remoteClipboardStatus, launchRemoteClient, type RemoteClient, type RemoteClipboardStatus,
  checkUpdate as checkUpdateApi, downloadUpdate, updateDownloadState,
  cancelUpdateDownload, runUpdateInstaller, updateCheckState,
  type SettingsDto, type SettingsPatch, type HistoryStats,
  type DeviceInfo, type UpdateResult, type SyncState, type PairingCode,
  type DownloadProgress,
} from "../ipc/settings";
import { QRCodeSVG } from "qrcode.react";
import { subscribeEvent } from "../ipc/events";
import { getNetdiskClients, type NetdiskClient } from "../ipc/chat";
import { DEFAULT_QUICK_ACTIONS, QUICK_ACTIONS, type QuickActionId } from "../utils/entryQuickActions";
import ToastDurations from "../components/ToastDurations";
import ClipboardExtras from "../components/ClipboardExtras";
import OcrEngines from "../components/OcrEngines";

const { Sider, Content } = Layout;
const { Text } = Typography;

/// GitHub 官方商标路径(lucide 无品牌图标,内联 SVG)
function GithubIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" style={{ verticalAlign: "-2px" }}>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

type SectionKey = "sync" | "general" | "clipboard" | "screenshot" | "about";

const SECTIONS: { key: SectionKey; label: string; icon: ReactNode }[] = [
  { key: "general", label: "通用", icon: <Icon name="sliders" size={15} /> },
  { key: "clipboard", label: "剪贴板", icon: <Icon name="clipboardList" size={15} /> },
  { key: "sync", label: "同步", icon: <Icon name="cloudUpload" size={15} /> },
  { key: "screenshot", label: "截图", icon: <Icon name="camera" size={15} /> },
  { key: "about", label: "关于", icon: <Icon name="info" size={15} /> },
];

export default function Settings() {
  const [s, setS] = useState<SettingsDto | null>(null);
  const sRef = useRef<SettingsDto | null>(null);
  const [stats, setStats] = useState<HistoryStats | null>(null);
  const [info, setInfo] = useState<{ version: string; os: string } | null>(null);
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [section, setSection] = useState<SectionKey>("general");
  const [availableUpdate, setAvailableUpdate] = useState(false);
  const { message } = AntApp.useApp();

  const refresh = useCallback(async () => {
    setS(await settingsGet());
  }, []);
  const refreshCachedDevices = useCallback(async () => {
    setDevices(await devicesCached());
  }, []);

  useEffect(() => {
    sRef.current = s;
  }, [s]);

  useEffect(() => {
    void refresh();
    void historyStats().then(setStats);
    void appInfo().then(setInfo);
    void devicesCached().then(setDevices);
  }, [refresh]);

  useEffect(() => {
    let disposed = false;
    void updateCheckState().then((r) => { if (!disposed) setAvailableUpdate(!!r?.hasUpdate); });
    const stops = [
      subscribeEvent<string>("settings-navigate", (e) => {
        if (SECTIONS.some((section) => section.key === e.payload)) setSection(e.payload as SectionKey);
      }),
      subscribeEvent<UpdateResult>("update-available", (e) => setAvailableUpdate(e.payload.hasUpdate)),
    ];
    return () => { disposed = true; stops.forEach((stop) => stop()); };
  }, []);

  /// 更新一项设置并保存;本地状态乐观更新,失败回读
  const applyPatch = useCallback(
    async (p: SettingsPatch): Promise<boolean> => {
      const previous = sRef.current;
      setS((prev) => (prev ? { ...prev, ...p } : prev));
      try {
        await settingsSet(p);
      } catch (e) {
        if (previous) {
          sRef.current = previous;
          setS((prev) => {
            if (!prev) return prev;
            const restored = { ...prev };
            for (const key of Object.keys(p) as (keyof SettingsDto)[]) {
              (restored as Record<string, unknown>)[key] = previous[key];
            }
            return restored;
          });
        }
        void message.error(String(e));
        await refresh().catch(() => {});
        return false;
      }
      if (p.maxHistory !== undefined || p.retentionDays !== undefined) {
        try {
          setStats(await historyStats());
        } catch (e) {
          void message.error(`刷新历史统计失败：${String(e)}`);
        }
      }
      return true;
    },
    [message, refresh],
  );
  const patch = useCallback(async (p: SettingsPatch) => { await applyPatch(p); }, [applyPatch]);

  if (!s) {
    return (
      <div style={{ display: "grid", placeItems: "center", height: "100vh" }}>
        <span style={{ color: "var(--ant-color-text-tertiary, #999)", fontSize: 13 }}>加载设置中…</span>
      </div>
    );
  }

  return (
    <Layout style={{ height: "100vh", background: "transparent" }}>
      <Sider className="settings-sider" width={168} style={{ background: "var(--ant-color-bg-container)", borderRight: "1px solid var(--ant-color-border-secondary, rgba(128,128,128,0.15))" }}>
        <div style={{ padding: "16px 16px 8px", fontSize: 15, fontWeight: 600 }}>设置</div>
        <Menu
          mode="inline"
          inlineIndent={16}
          selectedKeys={[section]}
          onClick={({ key }) => setSection(key as SectionKey)}
          style={{ background: "transparent", borderInlineEnd: "none" }}
          items={SECTIONS.map((sec) => ({
            key: sec.key,
            icon: sec.icon,
            label: sec.key === "about" && availableUpdate ? "关于 · 有更新" : sec.label,
          }))}
        />
      </Sider>
      <Content className="scroll-area" style={{ overflow: "auto", padding: "20px 28px 40px" }}>
        <div style={{ maxWidth: 620, margin: "0 auto" }}>
          {section === "sync" && (
            <SyncSection
              s={s}
              patch={patch}
              applyPatch={applyPatch}
              devices={devices}
              onDevicesChanged={refreshCachedDevices}
              onRefreshSettings={refresh}
            />
          )}
          {section === "general" && <GeneralSection s={s} patch={patch} />}
          {section === "clipboard" && (
            <ClipboardSection
              s={s}
              patch={patch}
              applyPatch={applyPatch}
              stats={stats}
              onClear={async (keepStarred) => {
                await historyClear(keepStarred);
                setStats(await historyStats());
                void message.success("历史已清空");
              }}
              onRefreshStats={async () => setStats(await historyStats())}
            />
          )}
          {section === "screenshot" && <ScreenshotSection s={s} patch={patch} applyPatch={applyPatch} />}
          {section === "about" && <AboutSection s={s} info={info} />}
        </div>
      </Content>
    </Layout>
  );
}

// ---- 通用小控件 ----

function Row({
  title, desc, children, emphasized,
}: {
  title: ReactNode;
  desc?: ReactNode;
  children: ReactNode;
  /** 总开关行:标题加粗、字号稍大,与子开关拉开层次 */
  emphasized?: boolean;
}) {
  return (
    <div
      className="settings-row"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 16,
        padding: emphasized ? "12px 0" : "10px 0",
      }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>
        <div
          style={{
            fontSize: emphasized ? 14 : 13.5,
            fontWeight: emphasized ? 600 : 400,
            color: emphasized ? "var(--ant-color-text, #333)" : undefined,
          }}
        >
          {title}
        </div>
        {desc && (
          <div style={{ fontSize: 11.5, color: "var(--ant-color-text-tertiary, #999)", marginTop: 2 }}>
            {desc}
          </div>
        )}
      </div>
      <div style={{ flexShrink: 0 }}>{children}</div>
    </div>
  );
}

function Toggle({
  checked, onChange, disabled, large,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  /** 总开关:默认尺寸(比 small 大一号) */
  large?: boolean;
}) {
  return (
    <Switch
      size={large ? undefined : "small"}
      checked={checked}
      onChange={onChange}
      disabled={disabled}
    />
  );
}

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <div style={{ fontSize: 13, fontWeight: 600, color: "var(--ant-color-text, #333)", margin: "18px 0 4px" }}>
      {children}
    </div>
  );
}

// ---- 同步 ----

const SYNC_STATUS_LABEL: Record<string, { text: string; color: string }> = {
  connecting: { text: "连接中", color: "gold" },
  connected: { text: "已连接", color: "green" },
  reconnecting: { text: "重连中", color: "gold" },
  disconnected: { text: "已断开", color: "default" },
  not_configured: { text: "未配对", color: "default" },
  offline: { text: "离线(凭证失效)", color: "red" },
};

function SyncSection({
  s, patch, applyPatch, devices, onDevicesChanged, onRefreshSettings,
}: {
  s: SettingsDto;
  patch: (p: SettingsPatch) => Promise<void>;
  applyPatch: (p: SettingsPatch) => Promise<boolean>;
  devices: DeviceInfo[] | null;
  onDevicesChanged: () => Promise<void>;
  onRefreshSettings: () => Promise<void>;
}) {
  const { message } = AntApp.useApp();
  const [syncState, setSyncState] = useState<SyncState | null>(null);
  const [pairing, setPairing] = useState<PairingCode | null>(null);
  const [authorizationCode, setAuthorizationCode] = useState("");
  const [activating, setActivating] = useState(false);
  // 设备列表手动刷新(从服务端拉真值)
  const [refreshingDevices, setRefreshingDevices] = useState(false);
  const refreshDevices = async () => {
    setRefreshingDevices(true);
    try {
      await syncDevicesRefresh();
      await onDevicesChanged();
    } catch (e) {
      void message.error(`刷新设备列表失败:${String(e)}`);
    } finally {
      setRefreshingDevices(false);
    }
  };
  // 配对码剩余有效秒数(每秒刷新;过期自动收起配对卡)
  const [pairRemaining, setPairRemaining] = useState(0);
  useEffect(() => {
    if (!pairing?.expiresAt) {
      setPairRemaining(0);
      return;
    }
    const exp = new Date(pairing.expiresAt).getTime();
    if (Number.isNaN(exp)) {
      setPairRemaining(0);
      return;
    }
    const tick = () => {
      const remain = Math.max(0, Math.floor((exp - Date.now()) / 1000));
      setPairRemaining(remain);
      if (remain === 0) {
        setPairing(null);
        void message.info("配对码已过期,请重新生成");
      }
    };
    tick();
    const t = window.setInterval(tick, 1000);
    return () => window.clearInterval(t);
  }, [pairing?.expiresAt]);
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [codeInput, setCodeInput] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [addressDraft, setAddressDraft] = useState<string | null>(null);
  const [savingAddress, setSavingAddress] = useState(false);
  const saving = useRef<Promise<boolean> | null>(null);
  const commitAddress = (): Promise<boolean> => {
    if (saving.current) return saving.current;
    if (addressDraft === null) return Promise.resolve(true);
    const serverUrl = addressDraft.trim().replace(/\/+$/, "");
    if (serverUrl === s.serverUrl) {
      setAddressDraft(null);
      return Promise.resolve(true);
    }
    try {
      const url = new URL(serverUrl);
      if (!/^https?:\/\//i.test(serverUrl) || !url.hostname || url.search || url.hash) throw new Error();
    } catch {
      void message.error("请输入完整的 HTTP 或 HTTPS 服务器地址");
      return Promise.resolve(false);
    }
    setTestResult(null);
    setSavingAddress(true);
    saving.current = applyPatch({ serverUrl }).then((ok) => {
      if (ok) setAddressDraft((draft) => draft === addressDraft ? null : draft);
      return ok;
    }).finally(() => {
      saving.current = null;
      setSavingAddress(false);
    });
    return saving.current;
  };

  // 实时连接状态(后端 sync-state 事件推送)
  useEffect(() => {
    let disposed = false;
    let statusVersion = 0;
    const stop = subscribeEvent<string>("sync-state", (e) => {
      statusVersion++;
      setSyncState((prev) => ({
        ...(prev ?? { isPaired: s.isPaired, serverUrl: s.serverUrl, deviceName: s.deviceName, deviceId: s.deviceId }),
        status: e.payload,
      }));
    });
    void (async () => {
      try {
        const version = statusVersion;
        const st = await syncGetState();
        if (disposed) return;
        setSyncState((prev) => statusVersion === version ? st : { ...st, status: prev?.status ?? st.status });
        // 打开设置页即从服务端拉设备真值(清掉本地缓存中的僵尸设备),再读缓存渲染
        await syncDevicesRefresh();
        if (!disposed) await onDevicesChanged();
      } catch {
        /* 浏览器环境 */
      }
    })();
    const refreshStatus = async () => {
      const version = statusVersion;
      try {
        const latest = await syncGetState();
        if (!disposed && statusVersion === version) setSyncState(latest);
      } catch {
        // 实时事件继续提供状态更新，轮询失败时保留当前显示。
      }
    };
    const timer = window.setInterval(() => void refreshStatus(), 2000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      stop();
    };
  }, [onDevicesChanged]);

  const doTest = async () => {
    if (!await commitAddress()) return;
    setTesting(true);
    setTestResult(null);
    try {
      const [ok, msg] = await syncTestConnection();
      if (ok) void message.success(msg);
      else void message.error(msg);
      setTestResult(msg);
    } catch (e) {
      void message.error(String(e));
    } finally {
      setTesting(false);
    }
  };

  const startPair = async () => {
    if (!await commitAddress()) return;
    try {
      const res = await syncPairCreate();
      if (res.code) {
        setPairing(res);
      } else {
        void message.error("服务器未返回配对码");
      }
    } catch (e) {
      void message.error(String(e));
    }
  };

  /// 关闭配对卡 = 作废配对码(与旧版语义一致)
  const cancelPair = () => {
    if (pairing) void syncPairRevoke(pairing.code).catch(() => {});
    setPairing(null);
  };

  const confirmPair = async () => {
    if (!await commitAddress()) return;
    if (activating) return;
    if (codeInput && !/^\d{6}$/.test(codeInput.trim())) {
      void message.error("请输入 6 位数字配对码");
      return;
    }
    try {
      setActivating(true);
      await syncPairConfirm(codeInput.trim(), authorizationCode.trim());
      setAuthorizationCode("");
      void message.success(codeInput ? "已加入同步组" : "服务器授权成功");
      setPairing(null);
      setCodeInput("");
      await onRefreshSettings();
      setSyncState(await syncGetState());
      await onDevicesChanged();
    } catch (e) {
      void message.error(String(e));
    } finally {
      setActivating(false);
    }
  };

  return (
    <>
      <SectionTitle>服务器</SectionTitle>
      <div className="settings-group">
      <Row title="服务器地址" desc="同步服务器的 HTTP 地址">
        <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
          <Input
            style={{ width: 220 }}
            aria-label="服务器地址"
            readOnly={savingAddress}
            value={addressDraft ?? s.serverUrl}
            onChange={(e) => { setAuthorizationCode(""); setCodeInput(""); setAddressDraft(e.target.value); }}
            onBlur={() => void commitAddress()}
            onPressEnter={(e) => { if (!e.nativeEvent.isComposing) e.currentTarget.blur(); }}
            onKeyDown={(e) => { if (e.key === "Escape") setAddressDraft(null); }}
            placeholder="https://sync.157342.xyz"
          />
          <Button size="small" loading={testing} onClick={() => void doTest()}>
            测试
          </Button>
        </span>
      </Row>
      <Row
        title="推送状态"
        desc={testResult ? `最近测试：${testResult}` : undefined}
      >
        {(() => {
          const st = SYNC_STATUS_LABEL[syncState?.status ?? "not_configured"] ?? SYNC_STATUS_LABEL.not_configured;
          return <Tag color={st.color}>{st.text}</Tag>;
        })()}
      </Row>
      <Row title="上传队列" desc={!s.isPaired ? "配对后开始上传" :
        syncState?.failedUploads ? "失败的条目保留在队列中，稍后自动重试" : undefined}>
        <span role="status" style={{ fontVariantNumeric: "tabular-nums" }}>
          {syncState?.pendingUploads == null ? "读取中…" :
            syncState.pendingUploads ? "待上传 " + syncState.pendingUploads + " 条" : "无待上传内容"}
          {!!syncState?.failedUploads && <Tag color="warning" style={{ marginInlineStart: 8 }}>
            其中 {syncState.failedUploads} 条失败
          </Tag>}
        </span>
      </Row>

      </div>
      <SectionTitle>设备</SectionTitle>
      <div className="settings-group">
      <Row title="设备名称" desc="同步与互传时展示给其他设备的名称">
        <Input
          style={{ width: 240 }}
          value={s.deviceName}
          onChange={(e) => void patch({ deviceName: e.target.value })}
        />
      </Row>
      <Row title="设备 ID">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <Text
            code
            className="settings-mono-code"
            style={{ width: 88, justifyContent: "center" }}
          >
            {s.deviceId.slice(0, 8)}
          </Text>
          <Tooltip title="复制完整设备 ID">
            <Button
              size="small"
              type="text"
              icon={<Icon name="copy" size={13} />}
              onClick={() => {
                void navigator.clipboard.writeText(s.deviceId);
                void message.success("已复制");
              }}
            />
          </Tooltip>
        </span>
      </Row>

      </div>
      <SectionTitle>服务器授权与配对</SectionTitle>
      <div className="settings-group">
      <Row title="服务器授权码" desc={s.isPaired ? "已有设备凭据。仅在需要更换授权时填写" : "向管理员获取。单独激活会创建新组，加入已有组请同时填写配对码"}>
        <Input.Password autoComplete="off" style={{ width: 230 }} placeholder="管理员签发的授权码"
          value={authorizationCode} onChange={e => setAuthorizationCode(e.target.value)}
          onPressEnter={() => { if (authorizationCode.trim()) void confirmPair(); }} />
      </Row>
      <Row
        title="生成配对码"
        desc="配对码仅用于加入此同步组，新设备还需服务器授权"
      >
        <Button size="small" icon={<Icon name="qrCode" size={13} />} onClick={() => void startPair()}>
          生成配对码
        </Button>
      </Row>
      <Row title="配对码（可选）" desc="加入已有组时，填写该组设备生成的 6 位码">
        <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
          <Input
            className="settings-mono-input"
            size="small"
            placeholder="6 位数字"
            maxLength={6}
            value={codeInput}
            onChange={(e) => setCodeInput(e.target.value.replace(/[^0-9]/g, ""))}
            onPressEnter={() => void confirmPair()}
            style={{ width: 150 }}
          />
          <Button className="settings-pair-button" size="small" type="primary" loading={activating} disabled={codeInput ? !/^\d{6}$/.test(codeInput) : !authorizationCode.trim()} onClick={() => void confirmPair()}>
            {codeInput ? "加入" : "授权"}
          </Button>
        </span>
      </Row>
      {pairing && (
        <Card size="small" style={{ marginTop: 8, borderColor: "var(--ant-color-primary, #2563EB)" }}>
          <div style={{ display: "flex", gap: 20, alignItems: "center" }}>
            {/* 左:二维码(固定宽,垂直居中) */}
            <div style={{ textAlign: "center", flexShrink: 0 }}>
              <QRCodeSVG
                value={pairing.qrPayload ?? `${s.serverUrl.replace(/\/$/, "")}/index?pairCode=${pairing.code}`}
                size={104}
                level="M"
              />
              <div style={{ fontSize: 10.5, color: "var(--ant-color-text-tertiary, #999)", marginTop: 6 }}>
                扫码直连
              </div>
            </div>
            {/* 右:说明 + 大码 + 倒计时(垂直居中) */}
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 12, color: "var(--ant-color-text-tertiary, #999)" }}>
                在另一台设备上输入此配对码
                {pairRemaining > 0 && (
                  <span
                    style={{
                      marginLeft: 6,
                      color: pairRemaining <= 60 ? "var(--ant-color-warning, #faad14)" : "var(--ant-color-text-quaternary, #bbb)",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    · {Math.floor(pairRemaining / 60)}:{String(pairRemaining % 60).padStart(2, "0")} 后过期
                  </span>
                )}
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10, margin: "10px 0 6px" }}>
                <div
                  className="settings-pairing-code"
                  role="button"
                  tabIndex={0}
                  aria-label={`复制配对码 ${pairing.code}`}
                  style={{
                    fontSize: 34,
                    fontWeight: 700,
                    letterSpacing: 8,
                    fontFamily: "monospace",
                    color: "var(--ant-color-text, #333)",
                    cursor: "pointer",
                  }}
                  title="点击复制配对码"
                  onClick={() => {
                    void navigator.clipboard.writeText(pairing.code);
                    void message.success("配对码已复制");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      void navigator.clipboard.writeText(pairing.code);
                      void message.success("配对码已复制");
                    }
                  }}
                >
                  {pairing.code}
                </div>
                <Tooltip title="复制配对码">
                  <Button
                    size="small"
                    type="text"
                    icon={<Icon name="copy" size={14} />}
                    onClick={() => {
                      void navigator.clipboard.writeText(pairing.code);
                      void message.success("配对码已复制");
                    }}
                  />
                </Tooltip>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontSize: 11, color: "var(--ant-color-text-quaternary, #bbb)" }}>
                  或在对方设备上扫描左侧二维码
                </span>
                <Button size="small" type="text" onClick={cancelPair} style={{ color: "var(--ant-color-text-tertiary, #999)" }}>
                  作废并关闭
                </Button>
              </div>
            </div>
          </div>
        </Card>
      )}

      </div>
      <SectionTitle>
        设备列表
        <Tooltip title="从服务端重新拉取设备列表">
          <Button
            size="small"
            type="text"
            loading={refreshingDevices}
            icon={!refreshingDevices ? <Icon name="refresh" size={12} style={{ opacity: 0.6 }} /> : undefined}
            onClick={() => void refreshDevices()}
            style={{ marginLeft: 4, width: 22, height: 22, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
          />
        </Tooltip>
      </SectionTitle>
      <div className="settings-group">
      {devices == null ? (
        <Text type="secondary" style={{ fontSize: 12 }}>加载中…</Text>
      ) : devices.length === 0 ? (
        <Text type="secondary" style={{ fontSize: 12 }}>
          暂无设备记录;完成配对并同步一次后,这里会显示所有已接入设备。
        </Text>
      ) : (
        devices.map((d) => (
          <Row
            key={d.id ?? d.name}
            title={
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <span
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    background: d.online ? "#22c55e" : "rgba(128,128,128,0.4)",
                    flexShrink: 0,
                  }}
                />
                {d.name ?? (d.id ?? "").slice(0, 8)}
                <Tooltip title="重命名设备">
                  <Button
                    size="small"
                    type="text"
                    aria-label={`重命名设备 ${d.name ?? ""}`}
                    icon={<Icon name="pencil" size={13} />}
                    style={{ width: 20, height: 20, padding: 0 }}
                    onClick={() => setRenaming({ id: d.id ?? "", name: d.name ?? "" })}
                  />
                </Tooltip>
                {d.isCurrent && <Tag style={{ marginInlineEnd: 0 }} color="blue">本机</Tag>}
              </span>
            }
            desc={[
              d.platform, d.version,
              d.ip ? d.ip.replace(/^::ffff:/, "") : null,
            ].filter(Boolean).join(" · ")}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Text
                type={d.online ? undefined : "secondary"}
                style={{ fontSize: 12, color: d.online ? "#22c55e" : undefined }}
              >
                {lastSeenText(d.online, d.lastSeenAt)}
              </Text>
              {!d.isCurrent && (
                <Popconfirm
                  title={`移除设备「${d.name ?? d.id}」?`}
                  description="该设备的配对凭证将立即失效,需要重新配对才能恢复同步。"
                  okText="移除"
                  okButtonProps={{ danger: true }}
                  cancelText="取消"
                  onConfirm={async () => {
                    try {
                      await syncRemoveDevice(d.id ?? "");
                      void message.success("设备已移除");
                      await onDevicesChanged();
                    } catch (e) {
                      void message.error(String(e));
                    }
                  }}
                >
                  <Tooltip title="移除设备">
                    <Button size="small" type="text" danger icon={<Icon name="trash" size={13} />} />
                  </Tooltip>
                </Popconfirm>
              )}
            </span>
          </Row>
        ))
      )}

      {/* 重命名设备弹窗 */}
      </div>
      <Modal
        title="重命名设备"
        open={renaming != null}
        okText="保存"
        cancelText="取消"
        onOk={async () => {
          if (!renaming) return;
          try {
            await syncRenameDevice(renaming.id, renaming.name);
            void message.success("已重命名");
            setRenaming(null);
            await onDevicesChanged();
          } catch (e) {
            void message.error(String(e));
          }
        }}
        onCancel={() => setRenaming(null)}
        destroyOnClose
      >
        <Input
          value={renaming?.name ?? ""}
          onChange={(e) =>
            setRenaming((prev) => (prev ? { ...prev, name: e.target.value } : prev))
          }
          maxLength={40}
          placeholder="设备名称"
        />
      </Modal>
    </>
  );
}

// ---- 通用 ----

function GeneralSection({
  s, patch,
}: {
  s: SettingsDto;
  patch: (p: SettingsPatch) => Promise<void>;
}) {
  return (
    <>
      <SectionTitle>外观</SectionTitle>
      <div className="settings-group">
      <Row title="主题">
        <Select
          size="small"
          style={{ width: 120 }}
          value={s.themeMode}
          onChange={(v) => void patch({ themeMode: v })}
          options={[
            { value: "system", label: "跟随系统" },
            { value: "light", label: "浅色" },
            { value: "dark", label: "深色" },
          ]}
        />
      </Row>
      <Row title="图标库">
        <Select
          size="small"
          style={{ width: 120 }}
          value={s.iconLibrary}
          onChange={(v) => void patch({ iconLibrary: v })}
          options={[
            { value: "lucide", label: "Lucide" },
            { value: "tabler", label: "Tabler" },
            { value: "phosphor", label: "Phosphor" },
            { value: "remix", label: "Remix" },
          ]}
        />
      </Row>

      </div>
      <SectionTitle>启动与窗口</SectionTitle>
      <div className="settings-group">
      <Row title="开机自启" desc="登录 Windows 后自动启动 NexClip">
        <Toggle checked={s.bootStartEnabled} onChange={(v) => void patch({ bootStartEnabled: v })} />
      </Row>
      <Row title="启动时最小化" desc="启动后仅在托盘运行,不弹出窗口">
        <Toggle checked={s.startMinimized} onChange={(v) => void patch({ startMinimized: v })} />
      </Row>
      <Row title="关闭到托盘" desc="点击关闭按钮时隐藏到托盘而不是退出">
        <Toggle checked={s.closeToTray} onChange={(v) => void patch({ closeToTray: v })} />
      </Row>
      <Row title="窗口出现位置" desc="呼出剪贴板窗口时的默认位置">
        <Select
          size="small"
          style={{ width: 120 }}
          value={s.windowPositionMode}
          onChange={(v) => void patch({ windowPositionMode: v })}
          options={[
            { value: "cursor", label: "跟随鼠标" },
            { value: "center", label: "屏幕中心" },
          ]}
        />
      </Row>
      <Row title="记住滚动位置" desc="重新打开剪贴板时保持上次的位置">
        <Toggle
          checked={s.rememberScrollPosition}
          onChange={(v) => void patch({ rememberScrollPosition: v })}
        />
      </Row>

      </div>
      <SectionTitle>更新</SectionTitle>
      <div className="settings-group">
      <Row title="自动检查并下载更新" desc="定期检查新版本，在后台下载安装包并校验">
        <Toggle checked={s.autoCheckUpdate} onChange={(v) => void patch({ autoCheckUpdate: v })} />
      </Row>
      {s.autoCheckUpdate && (
        <Row title="空闲时自动安装" desc="收起窗口且电脑空闲 5 分钟后更新并重启 NexClip。截图、贴图、标注或传输期间会推迟安装">
          <Toggle checked={s.autoInstallUpdate} onChange={(v) => void patch({ autoInstallUpdate: v })} />
        </Row>
      )}
      <Row title="更新下载来源">
        <Select
          size="small"
          style={{ width: 120 }}
          value={s.updateSource}
          onChange={(v) => void patch({ updateSource: v })}
          options={[
            { value: "direct", label: "官方直连（默认）" },
            { value: "github", label: "GitHub" },
          ]}
        />
      </Row>
      </div>
    </>
  );
}

// ---- 剪贴板 ----

function QuickActionSettings({ actions, onSave }: {
  actions: QuickActionId[];
  onSave: (actions: QuickActionId[]) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [order, setOrder] = useState(DEFAULT_QUICK_ACTIONS);
  const [enabled, setEnabled] = useState(actions);
  const [saving, setSaving] = useState(false);

  function customize() {
    setOrder([...actions, ...DEFAULT_QUICK_ACTIONS.filter((id) => !actions.includes(id))]);
    setEnabled(actions);
    setOpen(true);
  }

  function move(index: number, offset: number) {
    const next = [...order];
    const target = index + offset;
    [next[index], next[target]] = [next[target], next[index]];
    setOrder(next);
  }

  return (
    <Row title="条目快捷按钮" desc="选中或悬停条目时，在卡片右上角显示">
      <div className="quick-action-preview">
        {actions.length === 0 && <Text type="secondary">已隐藏</Text>}
        {actions.map((id) => (
          <Tooltip key={id} title={QUICK_ACTIONS[id].label}>
            <span><Icon name={QUICK_ACTIONS[id].icon} size={14} /></span>
          </Tooltip>
        ))}
        <Button size="small" onClick={customize}>自定义</Button>
      </div>
      <Modal
        title="自定义快捷按钮"
        centered
        width={380}
        open={open}
        onCancel={() => setOpen(false)}
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        onOk={async () => {
          setSaving(true);
          try {
            await onSave(order.filter((id) => enabled.includes(id)));
            setOpen(false);
          } finally {
            setSaving(false);
          }
        }}
        footer={(_, { OkBtn, CancelBtn }) => (
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Button type="link" style={{ marginRight: "auto", padding: 0 }} onClick={() => {
              setOrder(DEFAULT_QUICK_ACTIONS);
              setEnabled(DEFAULT_QUICK_ACTIONS);
            }}>恢复默认</Button>
            <CancelBtn />
            <OkBtn />
          </div>
        )}
      >
        <Text type="secondary">顺序从左到右，编辑和备注仅适用于文本。</Text>
        <div className="quick-action-options">
          {order.map((id, index) => {
            const { label, icon } = QUICK_ACTIONS[id];
            const checked = enabled.includes(id);
            return (
              <div className="quick-action-option" key={id}>
                <span style={{ color: checked ? undefined : "var(--ant-color-text-disabled)" }}>
                  <Icon name={icon} size={15} />{label}
                </span>
                <Button type="text" size="small" aria-label={"上移" + label} title="上移"
                  disabled={index === 0} onClick={() => move(index, -1)} icon={<Icon name="arrowUp" size={14} />} />
                <Button type="text" size="small" aria-label={"下移" + label} title="下移"
                  disabled={index === order.length - 1} onClick={() => move(index, 1)}
                  icon={<Icon name="arrowUp" size={14} style={{ transform: "rotate(180deg)" }} />} />
                <Switch size="small" aria-label={label} checked={checked} onChange={(show) => {
                  setEnabled(show ? [...enabled, id] : enabled.filter((action) => action !== id));
                }} />
              </div>
            );
          })}
        </div>
      </Modal>
    </Row>
  );
}

function UuClipboardRow({ isolated, onChange }: {
  isolated: boolean;
  onChange: (checked: boolean) => Promise<void>;
}) {
  const client = "uu";
  const name = "UU 远程";
  const [status, setStatus] = useState<RemoteClipboardStatus | "checking">("checking");
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const launching = useRef(false);

  const update = useCallback(async (start: boolean, manual = false) => {
    if (launching.current) return;
    const id = ++request.current;
    setRefreshing(manual);
    if (start) {
      launching.current = true;
      setStatus("starting");
    }
    if (start) setError("");
    try {
      let result = start ? await launchRemoteClient(client) : await remoteClipboardStatus(client);
      // 跟随启动仍在进行时，只读查询会等待这次启动结束。
      if (result === "starting") result = await remoteClipboardStatus(client);
      if (request.current === id) {
        setStatus(result);
        setError("");
      }
    } catch (e) {
      // A late handoff can finish after the native observation window.
      const observed = start ? await remoteClipboardStatus(client).catch(() => null) : null;
      if (request.current === id) {
        setStatus(observed ?? "checking");
        setError(!observed || observed === "ready" ? String(e) : "");
      }
    } finally {
      if (start) launching.current = false;
      if (request.current === id && manual) setRefreshing(false);
    }
  }, [client]);

  useEffect(() => {
    const refresh = () => void update(false);
    const stop = subscribeEvent<RemoteClient>("remote-clipboard-changed", ({ payload }) => {
      if (payload === client) refresh();
    });
    window.addEventListener("focus", refresh);
    refresh();
    return () => {
      ++request.current;
      window.removeEventListener("focus", refresh);
      stop();
    };
  }, [client, update]);

  const descriptions = {
    checking: "正在检测主控端…",
    missing: "未找到主控端，请检查 UU 远程安装目录",
    ready: isolated ? "无法确认剪贴板隔离时会取消启动" : "从 NexClip 启动时保留剪贴板权限",
    running: "正在运行，暂时读不到主控端的剪贴板权限，请稍后刷新",
    starting: isolated ? "正在验证剪贴板权限并启动主控端…" : "正在启动主控端…",
    restricted: isolated ? "已确认：主控端无本机剪贴板访问权限" : "本次仍受限，下次从 NexClip 启动时恢复普通权限",
    unrestricted: isolated ? "隔离未生效：主控端仍有本机剪贴板访问权限。请结束远控后从 UU 托盘退出，再在此受限启动" : "主控端有本机剪贴板访问权限",
  };
  const canStart = status === "ready" || status === "starting";
  const action = isolated ? "受限启动" : "普通启动";
  const busy = status === "starting" || saving || refreshing;
  const refreshLabel = "刷新 " + name + " 客户端状态";
  return (
    <Row
      title={<><span>{name}</span>{canStart && (
        <Button type="link" size="small" aria-label={action + " " + name} disabled={busy}
          style={{ height: "auto", fontSize: 12, marginLeft: 4 }} onClick={() => void update(true)}>
          {action}
        </Button>
      )}</>}
      desc={<span role="status">{error ? <Text type="danger">{error}</Text>
        : status === "unrestricted" && isolated ? <Text type="warning">{descriptions[status]}</Text>
        : descriptions[status]}</span>}
    >
      <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
        <Tooltip title={refreshLabel}>
          <Button type="text" size="small" aria-label={refreshLabel} disabled={busy}
            loading={refreshing} icon={<Icon name="refresh" size={14} style={{ opacity: 0.7 }} />}
            onClick={() => void update(false, true)} />
        </Tooltip>
        <span style={{ fontSize: 12 }}>禁用本机剪贴板</span>
        <Switch size="small" aria-label={"禁用 " + name + " 的本机剪贴板"} checked={isolated}
          disabled={busy} onChange={async (checked) => {
            setSaving(true);
            if (status === "ready") setError("");
            try { await onChange(checked); } finally { setSaving(false); }
          }} />
      </div>
    </Row>
  );
}

function NetdiskClientsSection() {
  const [open, setOpen] = useState(false);
  const [clients, setClients] = useState<NetdiskClient[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const request = useRef(0);

  const load = useCallback(async () => {
    const id = ++request.current;
    setLoading(true);
    setError(null);
    try {
      const next = await getNetdiskClients();
      if (request.current !== id) return;
      setClients(Array.isArray(next) ? next : []);
    } catch (e) {
      if (request.current !== id) return;
      setError(String(e));
      setClients((prev) => prev ?? []);
    } finally {
      if (request.current === id) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void load();
    return () => { request.current++; };
  }, [load, open]);

  return (
    <>
      <Button
        type="link"
        size="small"
        aria-label="查看支持的网盘"
        style={{ paddingInline: 0, height: 24 }}
        onClick={() => setOpen(true)}
      >
        支持列表
      </Button>
      <Modal
        title={
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            支持的网盘
            <Tooltip title="重新检测网盘客户端">
              <Button
                size="small"
                type="text"
                aria-label="刷新网盘客户端"
                loading={loading}
                icon={!loading ? <Icon name="refresh" size={13} style={{ opacity: 0.65 }} /> : undefined}
                onClick={() => void load()}
              />
            </Tooltip>
          </span>
        }
        open={open}
        onCancel={() => setOpen(false)}
        footer={null}
        centered
        width={440}
        destroyOnClose
      >
      <div className="settings-group" aria-label="支持的网盘" style={{ marginTop: 8 }}>
        {clients == null && !error ? (
          <Row title="正在检测网盘客户端" desc="检查本机已安装的受支持网盘客户端">
            <Text type="secondary" style={{ fontSize: 12 }}>加载中…</Text>
          </Row>
        ) : error ? (
          <Row title="网盘客户端检测失败" desc={<span role="status"><Text type="danger">{error}</Text></span>}>
            <Button size="small" onClick={() => void load()}>重试</Button>
          </Row>
        ) : clients && clients.length > 0 ? (
          clients.map((client) => (
            <Row
              key={client.id}
              title={client.name}
              desc={client.installed ? "已检测到本机客户端" : "未检测到本机客户端"}
            >
              <Tag color={client.installed ? "green" : "default"}>
                {client.installed ? "已安装" : "未安装"}
              </Tag>
            </Row>
          ))
        ) : (
          <Row title="暂无支持的网盘" desc="当前没有可检测的网盘客户端">
            <span />
          </Row>
        )}
      </div>
      </Modal>
    </>
  );
}

type HistoryLimitField = "maxHistory" | "retentionDays";

function HistoryLimits({
  s, applyPatch,
}: {
  s: SettingsDto;
  applyPatch: (p: SettingsPatch) => Promise<boolean>;
}) {
  const { message } = AntApp.useApp();
  const [maxHistoryDraft, setMaxHistoryDraft] = useState<number | null>(s.maxHistory);
  const [retentionDaysDraft, setRetentionDaysDraft] = useState<number | null>(s.retentionDays);
  const [busy, setBusy] = useState<HistoryLimitField | null>(null);
  const [pendingCleanup, setPendingCleanup] = useState<{
    field: HistoryLimitField;
    value: number;
    count: number;
  } | null>(null);

  useEffect(() => {
    setMaxHistoryDraft(s.maxHistory);
  }, [s.maxHistory]);

  useEffect(() => {
    setRetentionDaysDraft(s.retentionDays);
  }, [s.retentionDays]);

  const submit = async (field: HistoryLimitField, value: number) => {
    setBusy(field);
    try {
      return await applyPatch(field === "maxHistory" ? { maxHistory: value } : { retentionDays: value });
    } finally {
      setBusy(null);
    }
  };

  const requestApply = async (field: HistoryLimitField) => {
    const value = field === "maxHistory" ? maxHistoryDraft : retentionDaysDraft;
    const current = s[field];
    if (value == null) return;
    if (field === "maxHistory" && (value < 10 || value > 10000)) {
      void message.warning("历史条数上限范围为 10–10000");
      return;
    }
    if (field === "retentionDays" && (value < 0 || value > 3650)) {
      void message.warning("历史保留天数范围为 0–3650");
      return;
    }
    if (value === current) return;

    const shrinks = field === "maxHistory"
      ? value < current
      : current === 0 || (value > 0 && value < current);
    if (!shrinks) {
      await submit(field, value);
      return;
    }

    setBusy(field);
    try {
      const count = await invoke<number>("history_cleanup_count", {
        maxHistory: field === "maxHistory" ? value : null,
        retentionDays: field === "retentionDays" ? value : null,
      });
      if (!Number.isFinite(count) || count < 0) {
        throw new Error(`返回的清理条数无效：${String(count)}`);
      }
      setPendingCleanup({ field, value, count: Math.trunc(count) });
    } catch (e) {
      void message.error(`计算预计清理条数失败：${String(e)}`);
    } finally {
      setBusy(null);
    }
  };

  const retentionLabel = (days: number) => (days === 0 ? "不限" : `${days} 天`);

  return (
    <>
      <Row title="历史条数上限" desc="缩减时确认预计清理数量">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <InputNumber
            size="small"
            min={10}
            max={10000}
            step={50}
            precision={0}
            value={maxHistoryDraft}
            onChange={setMaxHistoryDraft}
          />
          <Button
            size="small"
            loading={busy === "maxHistory"}
            disabled={
              maxHistoryDraft == null
              || maxHistoryDraft < 10
              || maxHistoryDraft > 10000
              || maxHistoryDraft === s.maxHistory
              || busy != null
              || pendingCleanup != null
            }
            onClick={() => void requestApply("maxHistory")}
          >
            应用
          </Button>
        </span>
      </Row>
      <Row title="历史保留天数" desc="0 不限；缩减时确认预计清理数量">
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <InputNumber
            size="small"
            min={0}
            max={3650}
            precision={0}
            value={retentionDaysDraft}
            onChange={setRetentionDaysDraft}
          />
          <Button
            size="small"
            loading={busy === "retentionDays"}
            disabled={
              retentionDaysDraft == null
              || retentionDaysDraft < 0
              || retentionDaysDraft > 3650
              || retentionDaysDraft === s.retentionDays
              || busy != null
              || pendingCleanup != null
            }
            onClick={() => void requestApply("retentionDays")}
          >
            应用
          </Button>
        </span>
      </Row>
      <Modal
        open={pendingCleanup != null}
        title="确认缩减历史保留范围"
        okText={pendingCleanup ? (pendingCleanup.count > 0 ? `清理 ${pendingCleanup.count} 条` : "确认应用") : "确认"}
        okButtonProps={{ danger: (pendingCleanup?.count ?? 0) > 0 }}
        cancelText="取消"
        confirmLoading={pendingCleanup != null && busy === pendingCleanup.field}
        onCancel={() => {
          if (busy == null) setPendingCleanup(null);
        }}
        onOk={async () => {
          if (!pendingCleanup) return;
          const ok = await submit(pendingCleanup.field, pendingCleanup.value);
          if (ok) setPendingCleanup(null);
        }}
        destroyOnClose
      >
        {pendingCleanup && (
          <div style={{ lineHeight: 1.8 }}>
            {pendingCleanup.field === "maxHistory" ? (
              <>
                历史条数上限将从 <strong>{s.maxHistory}</strong> 调低至{" "}
                <strong>{pendingCleanup.value}</strong>。
              </>
            ) : (
              <>
                历史保留天数将从 <strong>{retentionLabel(s.retentionDays)}</strong> 调低至{" "}
                <strong>{retentionLabel(pendingCleanup.value)}</strong>。
              </>
            )}
            <br />
            预计立即清理 <strong>{pendingCleanup.count}</strong> 条未收藏历史，操作完成后保留条目数为准。
          </div>
        )}
      </Modal>
    </>
  );
}

function ClipboardSection({
  s, patch, applyPatch, stats, onClear, onRefreshStats,
}: {
  s: SettingsDto;
  patch: (p: SettingsPatch) => Promise<void>;
  applyPatch: (p: SettingsPatch) => Promise<boolean>;
  stats: HistoryStats | null;
  onClear: (keepStarred: boolean) => Promise<void>;
  onRefreshStats: () => Promise<void>;
}) {
  const [keepStarred, setKeepStarred] = useState(true);
  const [dirDraft, setDirDraft] = useState<string | null>(null);
  const { message } = AntApp.useApp();
  // 进程候选:下拉展开时才加载(枚举有可见窗口的用户进程,排除系统进程)
  const [procOptions, setProcOptions] = useState<{ value: string; label: string; icon?: string }[]>([]);
  const [procLoading, setProcLoading] = useState(false);
  const loadProcesses = async () => {
    setProcLoading(true);
    try {
      const list = await listUserProcesses();
      setProcOptions(list.map((p) => ({ value: p.name, label: p.display, icon: p.icon ?? undefined })));
    } catch {
      setProcOptions([]);
    } finally {
      setProcLoading(false);
    }
  };
  // 数据目录:系统文件夹选择对话框
  const commitDataDir = async (value: string) => {
    const ok = value.trim() === s.storageDir ? true : await applyPatch({ storageDir: value });
    setDirDraft(null);
    if (ok && value.trim() !== s.storageDir) {
      try {
        await onRefreshStats();
      } catch (e) {
        void message.error(`刷新历史统计失败：${String(e)}`);
      }
    }
  };
  const browseDataDir = async () => {
    try {
      const dir = await pickFolder();
      if (dir) await commitDataDir(dir);
    } catch (e) {
      setDirDraft(null);
      void message.error(`选择数据目录失败：${String(e)}`);
    }
  };
  return (
    <>
      <SectionTitle>监听</SectionTitle>
      <div className="settings-group">
      <Row title="启用剪贴板监听" desc="关闭后不再捕获新的复制内容">
        <Toggle checked={s.monitorEnabled} onChange={(v) => void patch({ monitorEnabled: v })} />
      </Row>
      <Row title="过滤剪贴板来源" desc="不记录 UU 远程和下方自定义进程写入的内容。此开关只影响历史采集。">
        <Toggle checked={s.appFilterEnabled} onChange={(v) => void patch({ appFilterEnabled: v })} />
      </Row>
      <div className="settings-row custom-filter-row">
        <div className="custom-filter-heading">
          <div className="custom-filter-title">自定义过滤进程</div>
          <div className="custom-filter-description">附加要忽略的进程名或可执行文件名。下拉列出当前活跃应用，也可直接输入后按回车添加。</div>
        </div>
        <Select
          className="custom-filter-select"
          mode="tags"
          size="small"
          style={{ width: "100%" }}
          suffixIcon={<DownOutlined className="custom-filter-select-arrow" />}
          value={s.customFilteredProcesses}
          placeholder="如 vmware-hostd"
          onChange={(v) => void patch({ customFilteredProcesses: v })}
          onOpenChange={(open) => {
            if (open) void loadProcesses();
          }}
          loading={procLoading}
          options={procOptions}
          optionFilterProp="label"
          optionRender={(opt) => (
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "2px 0" }}>
              {opt.data.icon ? (
                <img
                  className="app-icon"
                  src={convertFileSrc(opt.data.icon)}
                  width={16}
                  height={16}
                  onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
                />
              ) : (
                <span style={{ width: 16, flexShrink: 0 }} />
              )}
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {opt.label}
              </span>
              <span style={{ fontSize: 10.5, color: "var(--ant-color-text-quaternary, #bbb)", flexShrink: 0 }}>
                {opt.value}
              </span>
            </div>
          )}
        />
      </div>
      </div>
      <SectionTitle>远控软件</SectionTitle>
      <div className="settings-group">
        <UuClipboardRow isolated={s.remoteClipboardIsolation.uu}
          onChange={(uu) => patch({ remoteClipboardIsolation: { uu } })} />
        <Row title="UU 远程跟随 NexClip 启动"
          desc={s.remoteClipboardIsolation.uu
            ? "下次启动 NexClip 时在后台受限启动 UU，隔离失败则取消启动。已运行时跳过。"
            : "下次启动 NexClip 时在后台普通启动 UU，允许访问本机剪贴板。已运行时跳过。"}>
          <Switch size="small" aria-label="UU 远程跟随 NexClip 启动" checked={s.uuFollowStartup}
            onChange={checked => void patch({ uuFollowStartup: checked })} />
        </Row>
      </div>
      <SectionTitle>行为</SectionTitle>
      <div className="settings-group">
      <QuickActionSettings actions={s.entryQuickActions} onSave={(entryQuickActions) => patch({ entryQuickActions })} />
      <Row title="自动写回剪贴板" desc="其他设备同步的内容到达时,自动写入本机剪贴板(5 分钟内的推送)">
        <Toggle checked={s.autoPaste} onChange={(v) => void patch({ autoPaste: v })} />
      </Row>
      <Row title="通知" desc="同步事件与错误弹出系统通知">
        <Toggle checked={s.notifyEnabled} onChange={(v) => void patch({ notifyEnabled: v })} />
      </Row>
      <Row title="富文本支持" desc="捕获并写回带格式(HTML)内容;关闭后等同纯文本">
        <Toggle checked={s.richTextEnabled} onChange={(v) => void patch({ richTextEnabled: v })} />
      </Row>
      <Row title="粘贴键" desc="普通应用使用的粘贴快捷键;Chromium 类应用固定 Ctrl+V">
        <Select
          size="small"
          style={{ width: 120 }}
          value={s.pasteKey}
          onChange={(v) => void patch({ pasteKey: v })}
          options={[
            { value: "CtrlV", label: "Ctrl + V" },
            { value: "ShiftInsert", label: "Shift + Insert" },
          ]}
        />
      </Row>
      <ClipboardExtras />
      </div>
      <SectionTitle>容量</SectionTitle>
      <div className="settings-group">
        <HistoryLimits s={s} applyPatch={applyPatch} />
      </div>
      <SectionTitle>数据</SectionTitle>
      <div className="settings-group">
      <Row title="数据目录" desc="history.db 与图片缓存所在目录">
        <Tooltip title={s.resolvedStorageDir}>
          <Button
            size="small"
            icon={<Icon name="folderOpen" size={13} />}
            onClick={() => void openInExplorer(s.resolvedStorageDir)}
          >
            打开
          </Button>
        </Tooltip>
      </Row>
      <Row title="修改数据目录" desc="默认位置：%LOCALAPPDATA%/NexClip">
        <span className="settings-data-dir-control">
          <Button className="settings-data-dir-browse" size="small" icon={<Icon name="folderOpen" size={13} />} onClick={() => void browseDataDir()}>
            浏览
          </Button>
          <Input
            className="settings-data-dir-input"
            size="small"
            style={{ width: 220 }}
            placeholder="默认目录"
            value={dirDraft ?? s.storageDir}
            onChange={(e) => setDirDraft(e.target.value)}
            onBlur={() => {
              const v = dirDraft;
              if (v != null) void commitDataDir(v);
            }}
            onPressEnter={(e) => (e.target as HTMLInputElement).blur()}
          />
        </span>
      </Row>
      <Row title="当前占用">
        <span style={{ fontSize: 13 }}>
          {stats
            ? `${stats.count} 条(收藏 ${stats.starredCount}) · ${formatBytes(stats.dbSizeBytes)}`
            : "…"}
        </span>
      </Row>
      <Row title="清空历史" desc="删除所有剪贴板历史与图片缓存,不可恢复">
        <Popconfirm
          title="确认清空历史?"
          description={
            <Checkbox checked={keepStarred} onChange={(e) => setKeepStarred(e.target.checked)}>
              保留收藏条目
            </Checkbox>
          }
          okText="清空"
          okButtonProps={{ danger: true }}
          cancelText="取消"
          onConfirm={() => onClear(keepStarred)}
        >
          <Button size="small" danger>
            清空
          </Button>
        </Popconfirm>
      </Row>

      </div>
      <SectionTitle>智能识别</SectionTitle>
      <div className="settings-group">
      {/* 总开关:控制智能直达卡片整体(关闭时下方分类开关禁用) */}
      <Row
        emphasized
        title="智能直达卡片"
        desc="总开关:复制命中的内容时右下角显示快捷操作卡片"
      >
        <Toggle large checked={s.copyDirectEnabled} onChange={(v) => void patch({ copyDirectEnabled: v })} />
      </Row>
      <ToastDurations />
      <div
        style={{
          height: 1,
          background: "var(--ant-color-border-secondary, rgba(128,128,128,0.15))",
          margin: "4px 0 2px",
        }}
      />
      <Row title="颜色代码" desc="色值微预览与格式转换">
        <Toggle checked={s.smartColorEnabled} disabled={!s.copyDirectEnabled} onChange={(v) => void patch({ smartColorEnabled: v })} />
      </Row>
      <Row title="本地路径" desc="文件与目录路径一键打开所在位置">
        <Toggle checked={s.smartPathEnabled} disabled={!s.copyDirectEnabled} onChange={(v) => void patch({ smartPathEnabled: v })} />
      </Row>
      <Row title="网盘链接" desc="检测已安装客户端，有客户端时快捷打开分享链接">
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <NetdiskClientsSection />
          <Toggle checked={s.smartNetdiskEnabled} disabled={!s.copyDirectEnabled} onChange={(v) => void patch({ smartNetdiskEnabled: v })} />
        </div>
      </Row>
      <Row title="网页链接" desc="通用 URL 直达浏览器">
        <Toggle checked={s.smartUrlEnabled} disabled={!s.copyDirectEnabled} onChange={(v) => void patch({ smartUrlEnabled: v })} />
      </Row>
      </div>
      <SectionTitle>快捷键</SectionTitle>
      <div className="settings-group">
        <Row title="呼出剪贴板" desc="全局快捷键">
          <HotkeyInput value={s.hotkey} defaultValue="Alt+V" onCommit={(v) => applyPatch({ hotkey: v })} />
        </Row>
        <Row title="置顶开关" desc="全局快捷键">
          <HotkeyInput
            value={s.hotkeyTopmost}
            defaultValue="Ctrl+Alt+T"
            onCommit={(v) => applyPatch({ hotkeyTopmost: v })}
          />
        </Row>
        <Row title="打开复制的链接" desc="直达卡片显示时执行卡片主操作;否则打开剪贴板最近的链接">
          <HotkeyInput
            value={s.hotkeyOpenUrl}
            defaultValue="Ctrl+Alt+O"
            onCommit={(v) => applyPatch({ hotkeyOpenUrl: v })}
          />
        </Row>
        <Row title="打开设置" desc="全局快捷键">
          <HotkeyInput
            value={s.hotkeySettings}
            defaultValue="Alt+X"
            onCommit={(v) => applyPatch({ hotkeySettings: v })}
          />
        </Row>
      </div>
    </>
  );
}

// ---- 截图(独立分区) ----

const resolutionPresets = [
  { value: 0, label: "原始分辨率" },
  { value: 3840, label: "3840 px · 4K" },
  { value: 2560, label: "2560 px · QHD" },
  { value: 1920, label: "1920 px · 全高清" },
  { value: 1280, label: "1280 px · 高清" },
];

function ScreenshotResolution({ value, onChange }: { value: number; onChange: (value: number) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<number | null>(null);
  const custom = !resolutionPresets.some(option => option.value === value);
  const valid = draft !== null && Number.isInteger(draft) && draft >= 1 && draft <= 32768;
  const apply = () => {
    if (!valid) return;
    setEditing(false);
    onChange(draft);
  };
  return (
    <Row title="截图输出分辨率" desc="复制和保存时按长边等比缩小，小图保持原尺寸。滚动长截图只限制宽度">
      <Select
        aria-label="截图输出分辨率"
        style={{ width: 176 }}
        value={custom ? -1 : value}
        options={[...resolutionPresets, { value: -1, label: custom ? `自定义 · ${value} px` : "自定义…" }]}
        onSelect={(edge) => {
          if (edge !== -1) return onChange(edge);
          setDraft(value || 1920);
          setEditing(true);
        }}
      />
      <Modal title="自定义截图分辨率" width={360} open={editing}
        okText="应用" cancelText="取消" okButtonProps={{ disabled: !valid }}
        onCancel={() => setEditing(false)} onOk={apply}>
        <label htmlFor="screenshot-output-edge">长边上限（1–32768 像素）</label>
        <InputNumber id="screenshot-output-edge" value={draft} onChange={setDraft}
          onPressEnter={apply} style={{ display: "block", width: "100%", marginTop: 8 }}
          status={valid ? undefined : "error"} suffix="px" />
      </Modal>
    </Row>
  );
}

function ScreenshotSection({
  s, patch, applyPatch,
}: {
  s: SettingsDto;
  patch: (p: SettingsPatch) => Promise<void>;
  applyPatch: (p: SettingsPatch) => Promise<boolean>;
}) {
  const prefs = s.captureOptions ?? { cursor: false, outputMaxEdge: 0, excludedApps: [], pinCorner: "", zoom: 8, grid: false };
  const update = (change: Partial<SettingsDto["captureOptions"]>) =>
    void patch({ captureOptions: { ...prefs, ...change } });
  return (
    <>
      <SectionTitle>截图</SectionTitle>
      <div className="settings-group">
        <Row title="启用截图" desc="关闭后截图快捷键、托盘菜单与设置入口均不生效" emphasized>
          <Toggle checked={s.screenshotEnabled} onChange={(v) => void patch({ screenshotEnabled: v })} />
        </Row>
        <ScreenshotResolution value={prefs.outputMaxEdge ?? 0} onChange={outputMaxEdge => update({ outputMaxEdge })} />
        <Row title="截取鼠标指针" desc="在选区、整屏和活动窗口截图中保留指针">
          <Toggle checked={prefs.cursor} onChange={cursor => update({ cursor })} />
        </Row>
        <Row title="取色放大镜" desc="框选和取色时的局部放大倍数">
          <Select value={prefs.zoom} style={{ width: 110 }} onChange={zoom => update({ zoom })}
            options={[0,4,8,12,16].map(value => ({ value, label: value ? value + "×" : "隐藏" }))} />
        </Row>
        {!!prefs.zoom && <Row title="像素网格" desc="在取色放大镜内显示像素边界">
          <Toggle checked={prefs.grid} onChange={grid => update({ grid })} />
        </Row>}
        <Row title="贴图触发角" desc="鼠标在屏幕角落停留约半秒，隐藏或恢复全部贴图">
          <Select value={prefs.pinCorner} style={{ width: 110 }} onChange={pinCorner => update({ pinCorner })}
            options={["", "nw", "ne", "sw", "se"].map((value, i) => ({ value, label: ["关闭","左上角","右上角","左下角","右下角"][i] }))} />
        </Row>
        <Row title="忽略快捷键的应用" desc="前台进程匹配时，暂停 NexClip 全局快捷键。输入程序名并按回车">
          <Select mode="tags" placeholder="例如 game.exe" style={{ width: 230 }} maxTagCount="responsive"
            tokenSeparators={[",", "，", ";"]} value={prefs.excludedApps} onChange={excludedApps => update({ excludedApps })} />
        </Row>
        <Row title="延时截图" desc="右键托盘图标可选择 3、5 或 10 秒，再按截图快捷键取消">
          <span className="settings-shortcut-hint">托盘菜单</span>
        </Row>
        <Row title="快速框选" desc="进入截图后按住 Ctrl 拖动，松开鼠标直接复制">
          <span className="settings-shortcut-hint">Ctrl + 拖动</span>
        </Row>
        <Row title="智能选区" desc="指向按钮、面板或窗口自动框选，单击确认。滚轮向上扩大一级，向下缩小一级，也可以直接拖动框选">
          <span className="settings-shortcut-hint">滚轮</span>
        </Row>
        <Row title="贴图操作" desc="滚轮缩放，Ctrl + 滚轮调节透明度。Ctrl + 单击多选后可一起移动或调节透明度，Delete 关闭所选，Esc 取消选择。">
          <span className="settings-shortcut-hint">Ctrl + 单击</span>
        </Row>
      </div>
      <OcrEngines
        value={s.ocrEngine}
        onChange={(engineId) => applyPatch({ ocrEngine: engineId })}
      />
      <SectionTitle>全局快捷键</SectionTitle>
      <div className="settings-group">
        <Row title="截图(选区)" desc="拖拽选区后可标注、复制、保存、贴图或长图">
          <HotkeyInput
            value={s.hotkeyScreenshot}
            defaultValue="F1"
            onCommit={(v) => applyPatch({ hotkeyScreenshot: v })}
          />
        </Row>
        <Row title="截取光标所在屏幕" desc="整屏直接复制，不进入选区">
          <HotkeyInput
            value={s.hotkeyScreenshotScreen}
            defaultValue="Ctrl+Shift+F"
            onCommit={(v) => applyPatch({ hotkeyScreenshotScreen: v })}
          />
        </Row>
        <Row title="截取活动窗口" desc="截取前台窗口并直接复制，不进入选区">
          <HotkeyInput
            value={s.hotkeyScreenshotWindow}
            defaultValue="Ctrl+Shift+W"
            onCommit={(v) => applyPatch({ hotkeyScreenshotWindow: v })}
          />
        </Row>
        <Row title="全局批注" desc="在光标所在屏幕上绘图、添加文字或使用激光笔，再按快捷键或 Esc 清空并退出">
          <HotkeyInput
            value={s.hotkeyAnnotation}
            defaultValue="Ctrl+Alt+D"
            onCommit={(v) => applyPatch({ hotkeyAnnotation: v })}
          />
        </Row>
        <Row title="剪贴板贴图" desc="把剪贴板里的图片贴到屏幕">
          <HotkeyInput
            value={s.hotkeyPin}
            defaultValue="F3"
            onCommit={(v) => applyPatch({ hotkeyPin: v })}
          />
        </Row>
      </div>
      <SectionTitle>操作快捷键(选区确认后)</SectionTitle>
      <div className="settings-group">
        <Row title="复制选区" desc="Enter 或 Ctrl+C,结果自动入剪贴板历史">
          <span className="settings-shortcut-hint" style={hintStyle}>Enter / Ctrl+C</span>
        </Row>
        <Row title="另存为" desc="Ctrl+S 打开保存对话框(记忆上次目录)">
          <span className="settings-shortcut-hint" style={hintStyle}>Ctrl+S</span>
        </Row>
        <Row title="取消截图" desc="Esc 或右键;会话中再按截图快捷键也可强制取消">
          <span className="settings-shortcut-hint" style={hintStyle}>Esc</span>
        </Row>
        <Row title="微调选区" desc="方向键移动 1 像素，按住 Shift 调整宽高，按住 Ctrl 步长变为 10 像素">
          <span className="settings-shortcut-hint" style={hintStyle}>方向键 / Shift / Ctrl</span>
        </Row>
      </div>
    </>
  );
}

const hintStyle: React.CSSProperties = {
  color: "var(--ant-color-text-tertiary, #999)",
};

/// 快捷键捕获输入框:聚焦后按组合键即捕获,Esc 放弃
function HotkeyInput({
  value, defaultValue, onCommit,
}: {
  value: string;
  defaultValue: string;
  onCommit: (v: string) => Promise<boolean>;
}) {
  const [capturing, setCapturing] = useState(false);
  const [draft, setDraft] = useState(value);
  const escapeHintId = useId();

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const format = (e: React.KeyboardEvent<HTMLInputElement>): string | null => {
    const { key, ctrlKey, altKey, shiftKey, metaKey } = e;
    if (["Control", "Shift", "Alt", "Meta"].includes(key)) return null;
    const parts: string[] = [];
    if (ctrlKey) parts.push("Ctrl");
    if (altKey) parts.push("Alt");
    if (shiftKey) parts.push("Shift");
    if (metaKey) parts.push("Win");
    const k = key.length === 1 ? key.toUpperCase() : key;
    parts.push(k);
    return parts.join("+");
  };

  const commit = async (combo: string) => {
    setDraft(combo);
    const ok = await onCommit(combo);
    setDraft(ok ? combo : value);
  };

  return (
    <div className="settings-hotkey-control" style={{ display: "flex", alignItems: "center", gap: 6 }}>
      {capturing && (
        <span
          id={escapeHintId}
          className="settings-hotkey-escape-hint"
          style={{ fontSize: 11, color: "var(--ant-color-text-tertiary, #999)", whiteSpace: "nowrap" }}
        >
          按 Esc 取消
        </span>
      )}
      <Input
        className="settings-mono-input"
        size="small"
        readOnly
        aria-describedby={capturing ? escapeHintId : undefined}
        style={{ width: 150, cursor: "pointer", textAlign: "center" }}
        value={capturing ? "按下组合键…" : draft}
        onFocus={() => {
          setCapturing(true);
          setDraft(value);
        }}
        onBlur={() => {
          setCapturing(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
            return;
          }
          e.preventDefault();
          if (e.key === "Escape") {
            (e.target as HTMLInputElement).blur();
            return;
          }
          const combo = format(e);
          if (combo) {
            (e.target as HTMLInputElement).blur();
            void commit(combo);
          }
        }}
      />
      <Tooltip title="恢复默认快捷键">
        <Button
          type="text"
          size="small"
          aria-label={"恢复默认快捷键 " + defaultValue}
          title="恢复默认"
          disabled={value === defaultValue}
          icon={<Icon name="refresh" size={14} />}
          onClick={() => {
            setCapturing(false);
            void commit(defaultValue);
          }}
        />
      </Tooltip>
    </div>
  );
}

// ---- 关于 ----

function updateStatus(dl: DownloadProgress | null, autoInstall: boolean) {
  if (!dl) return null;
  if (dl.error) return dl.error;
  if (dl.phase === "installing") return "正在更新，完成后将重启 NexClip";
  if (dl.phase === "cancelled") return "下载已取消";
  if (dl.phase !== "ready") return null;
  if (!dl.installedCopy) return "安装包已校验。当前运行的是独立副本，请打开下载目录手动安装";
  return autoInstall
    ? "安装包已校验。收起窗口且电脑空闲 5 分钟后自动更新并重启 NexClip"
    : "安装包已校验，更新后将重启 NexClip";
}

function AboutSection({
  s, info,
}: {
  s: SettingsDto;
  info: { version: string; os: string } | null;
}) {
  const { message } = AntApp.useApp();
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<UpdateResult | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const dl = progress && progress.version === result?.latestVersion && progress.sha256 === result.sha256
    ? progress : null;
  const ready = dl?.phase === "ready" || dl?.phase === "installFailed";
  const status = updateStatus(dl, s.autoCheckUpdate && s.autoInstallUpdate);
  const directory = dl?.directory;

  useEffect(() => {
    let readResult = true;
    let readProgress = true;
    const stopCheck = subscribeEvent<UpdateResult>("update-available", ({ payload }) => {
      readResult = false;
      setResult(payload);
    });
    const stopDownload = subscribeEvent<DownloadProgress | null>("update-download-progress", ({ payload }) => {
      readProgress = false;
      setProgress(payload);
    });
    void updateCheckState().then((r) => { if (readResult) setResult(r); });
    void updateDownloadState().then((p) => { if (readProgress) setProgress(p); });
    return () => {
      readResult = readProgress = false;
      stopCheck();
      stopDownload();
    };
  }, []);

  const doCheck = async () => {
    setChecking(true);
    try {
      const r = await checkUpdateApi();
      if (!r.success) {
        void message.error(r.errorMessage ?? "检查更新失败");
      } else {
        setResult(r);
        if (!r.hasUpdate) void message.success("已是最新版本");
      }
    } catch (e) {
      void message.error(String(e));
    } finally {
      setChecking(false);
    }
  };

  const runAction = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (e) {
      void message.error(String(e));
    }
  };

  return (
    <>
      <SectionTitle>关于</SectionTitle>
      <div className="settings-group">
      <div style={{ textAlign: "center", padding: "28px 0 8px" }}>
        <img
          className="app-icon"
          src="app-icon.png"
          alt="NexClip"
          width={72}
          height={72}
          style={{ marginBottom: 10 }}
        />
        <div style={{ fontSize: 22, fontWeight: 700, letterSpacing: 1 }}>NexClip</div>
        <div style={{ fontSize: 12, color: "var(--ant-color-text-tertiary, #999)", marginTop: 4 }}>
          跨设备剪贴板同步 · Tauri 版
        </div>
        <Tag style={{ marginTop: 10 }} color="blue">
          v{info?.version ?? "…"}
        </Tag>
      </div>
      <Row title="运行环境">
        <span style={{ fontSize: 13 }}>{info?.os ?? "…"}</span>
      </Row>
      <Row
        title="检查更新"
        desc={`官方版本清单 · 首选下载渠道为${s.updateSource === "direct" ? "官方直连" : " GitHub"}`}
      >
        <Button size="small" loading={checking} onClick={() => void doCheck()}>
          检查
        </Button>
      </Row>
      {result?.success && result.hasUpdate && (
        <Card size="small" style={{ marginTop: 12, borderColor: "var(--ant-color-primary, #2563EB)" }}>
          <div style={{ fontSize: 13.5, fontWeight: 600 }}>
            {result.releaseTitle || `NexClip v${result.latestVersion}`}
          </div>
          <div style={{ fontSize: 12, color: "var(--ant-color-text-tertiary, #999)", margin: "4px 0 8px" }}>
            {result.currentVersion} → {result.latestVersion}
            {result.fileSize ? ` · ${formatBytes(result.fileSize)}` : ""}
          </div>
          {result.releaseNotes && (
            <div
              className="release-notes"
              style={{
                fontSize: 12.5,
                lineHeight: 1.65,
                maxHeight: 180,
                overflow: "auto",
                padding: "10px 14px",
                borderRadius: 6,
                background: "rgba(128,128,128,0.08)",
              }}
            >
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{result.releaseNotes}</ReactMarkdown>
            </div>
          )}
          {dl?.phase === "downloading" ? (
            <div style={{ marginTop: 10 }}>
              <Progress percent={dl.percent} size="small" status="active" />
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span style={{ fontSize: 12 }}>
                  {formatBytes(dl.downloaded)} / {formatBytes(dl.total)}
                </span>
                <Button size="small" type="text" danger onClick={() => void runAction(cancelUpdateDownload)}>
                  取消
                </Button>
              </div>
            </div>
          ) : (
            <div style={{ marginTop: 10 }}>
              {status && <div role="status" style={{ fontSize: 12, marginBottom: 8 }}>{status}</div>}
              {dl?.phase !== "installing" && (
                <div style={{ display: "flex", gap: 8 }}>
                  {ready ? dl?.installedCopy && (
                    <Button size="small" type="primary"
                      onClick={() => void runAction(() => runUpdateInstaller(result.latestVersion))}>
                      {dl.phase === "installFailed" ? "重试安装并重启" : "立即更新并重启"}
                    </Button>
                  ) : (
                    <Button size="small" type="primary"
                      onClick={() => void runAction(() => downloadUpdate(result.latestVersion))}>
                      {dl?.phase === "failed" ? "重试下载" : "下载更新"}
                    </Button>
                  )}
                  {ready && directory && (
                    <Button size="small" onClick={() => void runAction(() => openInExplorer(directory))}>
                      打开下载目录
                    </Button>
                  )}
                  <Button size="small" onClick={() => void openInExplorer(result.releaseUrl)}>
                    发布页
                  </Button>
                </div>
              )}
            </div>
          )}
        </Card>
      )}
      <Row title="项目主页">
        <Button
          size="small"
          icon={<GithubIcon size={13} />}
          onClick={() => {
            void openInExplorer("https://github.com/yixing233/nexclip/releases");
            void message.success("已在浏览器打开");
          }}
        >
          GitHub
        </Button>
      </Row>
      </div>
    </>
  );
}
