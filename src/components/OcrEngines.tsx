import { useCallback, useEffect, useRef, useState } from "react";
import { App as AntApp, Button, Popconfirm, Progress, Radio, Tag, Tooltip } from "antd";
import type { ReactNode } from "react";
import {
  ocrEngineCancelDownload,
  ocrEngineDownload,
  ocrEngineDownloadState,
  ocrEngineRemove,
  ocrEnginesList,
  type DownloadProgress,
  type EngineInfo,
} from "../ipc/ocr";
import { subscribeEvent } from "../ipc/events";
import { Icon } from "../icons";
import { formatBytes, openInExplorer } from "../ipc/settings";

interface OcrEnginesProps {
  value: string;
  onChange: (engineId: string) => Promise<boolean>;
}

function isActiveStatus(status: DownloadProgress["status"]): boolean {
  return status === "downloading" || status === "installing";
}

export default function OcrEngines({ value, onChange }: OcrEnginesProps) {
  const { message } = AntApp.useApp();
  const [engines, setEngines] = useState<EngineInfo[] | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [selectingId, setSelectingId] = useState<string | null>(null);
  const [pendingDownloadId, setPendingDownloadId] = useState<string | null>(null);
  const [cancelingId, setCancelingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const listRequestRef = useRef(0);
  const enginesRef = useRef<EngineInfo[]>([]);
  const taskEpochRef = useRef(0);

  const refreshEngines = useCallback(async (): Promise<boolean> => {
    const requestId = ++listRequestRef.current;
    try {
      const list = await ocrEnginesList();
      if (!mountedRef.current || requestId !== listRequestRef.current) return false;
      enginesRef.current = list;
      setEngines(list);
      setLoadError(null);
      return true;
    } catch (error) {
      if (!mountedRef.current || requestId !== listRequestRef.current) return false;
      setLoadError(`读取 OCR 引擎列表失败：${String(error)}`);
      return false;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let disposed = false;
    let eventVersion = 0;

    const handleProgress = (payload: DownloadProgress) => {
      if (disposed) return;
      eventVersion += 1;
      taskEpochRef.current += 1;
      setPendingDownloadId((current) => (current === payload.engineId ? null : current));
      setCancelingId((current) => (current === payload.engineId ? null : current));

      if (isActiveStatus(payload.status)) {
        setProgress(payload);
        return;
      }

      if (payload.status === "ready") {
        setProgress(null);
        const engineName = enginesRef.current.find((engine) => engine.id === payload.engineId)?.name ?? payload.engineId;
        void refreshEngines().then((ok) => {
          if (!disposed && ok) {
            void message.success(`${engineName} 安装完成，可在列表中手动选择`);
          }
        });
        return;
      }

      setProgress(payload);
    };

    const stop = subscribeEvent<DownloadProgress>("ocr-engine-download-progress", ({ payload }) => {
      handleProgress(payload);
    });

    void (async () => {
      const snapshotVersion = eventVersion;
      const listPromise = refreshEngines();
      try {
        const snapshot = await ocrEngineDownloadState();
        if (disposed || eventVersion !== snapshotVersion) return;
        if (snapshot?.status === "ready") {
          setProgress(null);
          void refreshEngines();
        } else {
          setProgress(snapshot);
        }
      } catch (error) {
        if (!disposed && eventVersion === snapshotVersion) {
          setLoadError(`读取 OCR 下载状态失败：${String(error)}`);
        }
      }
      await listPromise;
    })();

    return () => {
      disposed = true;
      mountedRef.current = false;
      stop();
    };
  }, [message, refreshEngines, reloadKey]);

  const activeTask = progress && isActiveStatus(progress.status) ? progress : null;
  const taskBusy = activeTask !== null
    || pendingDownloadId !== null
    || cancelingId !== null
    || removingId !== null;

  const selectEngine = async (engine: EngineInfo) => {
    if (selectingId || engine.id === value) return;
    setSelectingId(engine.id);
    try {
      const ok = await onChange(engine.id);
      if (ok && mountedRef.current) {
        void message.success(`已切换到 ${engine.name}`);
      }
    } catch (error) {
      if (mountedRef.current) void message.error(String(error));
    } finally {
      if (mountedRef.current) setSelectingId(null);
    }
  };

  const downloadEngine = async (engine: EngineInfo) => {
    if (!engine.supported || activeTask || pendingDownloadId) return;
    taskEpochRef.current += 1;
    const requestEpoch = taskEpochRef.current;
    setPendingDownloadId(engine.id);
    setProgress((current) => (current && !isActiveStatus(current.status) ? null : current));
    try {
      await ocrEngineDownload(engine.id);
    } catch (error) {
      if (!mountedRef.current || taskEpochRef.current !== requestEpoch) return;
      setProgress({
        engineId: engine.id,
        status: "error",
        downloaded: 0,
        total: engine.downloadBytes,
        error: String(error),
      });
    } finally {
      if (mountedRef.current && taskEpochRef.current === requestEpoch) {
        setPendingDownloadId((current) => (current === engine.id ? null : current));
      }
    }
  };

  const cancelDownload = async (engineId: string) => {
    if (cancelingId) return;
    const requestEpoch = taskEpochRef.current;
    setCancelingId(engineId);
    try {
      await ocrEngineCancelDownload(engineId);
      if (!mountedRef.current || taskEpochRef.current !== requestEpoch) return;
      setProgress((current) => {
        if (current?.engineId !== engineId) return current;
        return isActiveStatus(current.status) ? { ...current, status: "cancelled" } : null;
      });
    } catch (error) {
      if (mountedRef.current && taskEpochRef.current === requestEpoch) {
        void message.error(`取消下载失败：${String(error)}`);
      }
    } finally {
      if (mountedRef.current && taskEpochRef.current === requestEpoch) {
        setCancelingId(null);
      }
    }
  };

  const dismissProgress = (engineId: string) => {
    setProgress((current) => (current?.engineId === engineId ? null : current));
  };

  const removeEngine = async (engine: EngineInfo) => {
    if (engine.builtIn || (engine.category !== "formula" && engine.id === value) || engine.id === removingId) return;
    setRemovingId(engine.id);
    try {
      await ocrEngineRemove(engine.id);
      if (!mountedRef.current) return;
      const ok = await refreshEngines();
      if (ok && mountedRef.current) void message.success(`${engine.name} 已删除`);
    } catch (error) {
      if (mountedRef.current) void message.error(`删除引擎失败：${String(error)}`);
    } finally {
      if (mountedRef.current) setRemovingId(null);
    }
  };

  const openEngineUrl = async (url: string | null, label: string) => {
    if (!url) return;
    try {
      await openInExplorer(url);
    } catch (error) {
      if (mountedRef.current) void message.error(`打开${label}失败：${String(error)}`);
    }
  };

  const renderAction = (engine: EngineInfo, rowProgress: DownloadProgress | null): ReactNode => {
    if (rowProgress?.status === "downloading") {
      return (
        <Button
          size="small"
          loading={cancelingId === engine.id}
          onClick={() => void cancelDownload(engine.id)}
        >
          取消
        </Button>
      );
    }
    if (rowProgress?.status === "installing") {
      return (
        <span style={{ fontSize: 12, color: "var(--ant-color-primary, #1677ff)" }}>
          安装中…
        </span>
      );
    }
    if (rowProgress?.status === "error") {
      return (
        <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
          <Button size="small" type="primary" onClick={() => void downloadEngine(engine)}>
            重试
          </Button>
          <Button size="small" onClick={() => dismissProgress(engine.id)}>
            取消
          </Button>
        </div>
      );
    }
    if (rowProgress?.status === "cancelled") {
      return (
        <Button size="small" onClick={() => void downloadEngine(engine)}>
          重试
        </Button>
      );
    }

    if (engine.installed) {
      if (engine.builtIn) {
        return (
          <Tooltip title="Windows 系统引擎随应用预装，不可删除">
            <span style={{ display: "inline-block" }}>
              <Button size="small" danger disabled>删除</Button>
            </span>
          </Tooltip>
        );
      }
      if (engine.category !== "formula" && engine.id === value) {
        return (
          <Tooltip title="请先切换到其他引擎后再删除">
            <span style={{ display: "inline-block" }}>
              <Button size="small" danger disabled>删除</Button>
            </span>
          </Tooltip>
        );
      }
      if (removingId === engine.id) {
        return <Button size="small" danger loading disabled>删除</Button>;
      }
      const removeButton = (
        <Button size="small" danger disabled={taskBusy}>删除</Button>
      );
      if (taskBusy) {
        return (
          <Tooltip title="请等待当前下载或安装结束">
            <span style={{ display: "inline-block" }}>{removeButton}</span>
          </Tooltip>
        );
      }
      return (
        <Popconfirm
          title={`确定删除 ${engine.name}？`}
          description="删除后需要重新下载才能使用。"
          okText="删除"
          cancelText="取消"
          onConfirm={() => void removeEngine(engine)}
        >
          {removeButton}
        </Popconfirm>
      );
    }

    if (!engine.supported) {
      return (
        <span style={{ fontSize: 12, color: "var(--ant-color-text-tertiary, #999)" }}>
          当前平台不支持
        </span>
      );
    }

    const otherTaskBusy = (activeTask !== null && activeTask.engineId !== engine.id)
      || (pendingDownloadId !== null && pendingDownloadId !== engine.id)
      || (cancelingId !== null && cancelingId !== engine.id)
      || (removingId !== null && removingId !== engine.id);
    return (
      <Button
        size="small"
        type="primary"
        loading={pendingDownloadId === engine.id}
        disabled={otherTaskBusy}
        onClick={() => void downloadEngine(engine)}
      >
        下载
      </Button>
    );
  };

  return (
    <>
      <div style={{ fontSize: 13, fontWeight: 600, color: "var(--ant-color-text, #333)", margin: "18px 0 4px" }}>
        OCR 引擎
      </div>
      <div className="settings-group">
        <div
          style={{
            fontSize: 12,
            lineHeight: 1.6,
            color: "var(--ant-color-text-tertiary, #999)",
            padding: "2px 0 8px",
          }}
        >
          截图 OCR 与历史图片 OCR 共用所选引擎。外部引擎需下载安装后手动选择，不会自动切换。
        </div>

        {loadError && (
          <div
            role="alert"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
              padding: "8px 0",
              marginBottom: 4,
              color: "var(--ant-color-error, #ff4d4f)",
              fontSize: 12,
            }}
          >
            <span>{loadError}</span>
            <Button size="small" onClick={() => setReloadKey((key) => key + 1)}>
              重新加载
            </Button>
          </div>
        )}

        {!engines && !loadError && (
          <div style={{ padding: "12px 0", fontSize: 12.5, color: "var(--ant-color-text-tertiary, #999)" }}>
            正在读取 OCR 引擎…
          </div>
        )}

        {engines?.length === 0 && (
          <div style={{ padding: "12px 0", fontSize: 12.5, color: "var(--ant-color-text-tertiary, #999)" }}>
            暂无可用 OCR 引擎。
          </div>
        )}

        {engines?.map((engine, index) => {
          const isFormula = engine.category === "formula";
          const selected = !isFormula && engine.id === value;
          const rowProgress = progress?.engineId === engine.id ? progress : null;
          const total = rowProgress?.total ?? null;
          const percent = total && total > 0
            ? Math.max(0, Math.min(100, Math.round((rowProgress!.downloaded / total) * 100)))
            : 0;

          return (
            <div
              key={engine.id}
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 12,
                padding: "12px 0",
                borderTop: index === 0
                  ? "none"
                  : "1px solid var(--ant-color-border-secondary, rgba(128,128,128,0.15))",
              }}
            >
              {isFormula ? (
                <div style={{ width: 22, paddingTop: 2, display: "flex", justifyContent: "center" }}>
                  <Icon name="formula" size={16} />
                </div>
              ) : (
                <Radio
                  checked={selected}
                  disabled={!engine.installed || !engine.supported || selectingId !== null}
                  aria-label={`使用 ${engine.name}`}
                  style={{ marginTop: 1 }}
                  onChange={() => void selectEngine(engine)}
                />
              )}

              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <span
                    style={{
                      fontSize: 13.5,
                      fontWeight: selected ? 600 : 500,
                      color: "var(--ant-color-text, #333)",
                    }}
                  >
                    {engine.name}
                  </span>
                  {engine.version && (
                    <span style={{ fontSize: 11.5, color: "var(--ant-color-text-tertiary, #999)" }}>
                      v{engine.version}
                    </span>
                  )}
                  {engine.builtIn && <Tag style={{ marginInlineEnd: 0 }}>系统内置</Tag>}
                  {selected && <Tag color="blue" style={{ marginInlineEnd: 0 }}>当前使用</Tag>}
                  {isFormula && engine.installed && <Tag color="green" style={{ marginInlineEnd: 0 }}>已就绪</Tag>}
                  {!engine.builtIn && !engine.installed && engine.supported && (
                    <Tag style={{ marginInlineEnd: 0 }}>未安装</Tag>
                  )}
                  {!engine.supported && <Tag style={{ marginInlineEnd: 0 }}>当前平台不支持</Tag>}
                  {selectingId === engine.id && (
                    <span style={{ fontSize: 11.5, color: "var(--ant-color-text-tertiary, #999)" }}>
                      切换中…
                    </span>
                  )}
                </div>

                <div
                  style={{
                    marginTop: 3,
                    fontSize: 12,
                    lineHeight: 1.55,
                    color: "var(--ant-color-text-secondary, #666)",
                  }}
                >
                  {engine.description}
                </div>

                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    flexWrap: "wrap",
                    marginTop: 5,
                    fontSize: 11.5,
                    color: "var(--ant-color-text-tertiary, #999)",
                  }}
                >
                  {engine.builtIn ? (
                    <span>随系统预装</span>
                  ) : engine.downloadBytes !== null ? (
                    <span>下载大小：{formatBytes(engine.downloadBytes)}</span>
                  ) : null}
                  {engine.licenseUrl && (
                    <>
                      <span aria-hidden="true">·</span>
                      <Button
                        type="link"
                        size="small"
                        style={{ paddingInline: 0, height: "auto", fontSize: 11.5 }}
                        onClick={() => void openEngineUrl(engine.licenseUrl, "许可协议")}
                      >
                        许可协议
                      </Button>
                    </>
                  )}
                  {engine.projectUrl && (
                    <>
                      <span aria-hidden="true">·</span>
                      <Button
                        type="link"
                        size="small"
                        style={{ paddingInline: 0, height: "auto", fontSize: 11.5 }}
                        onClick={() => void openEngineUrl(engine.projectUrl, "项目主页")}
                      >
                        项目主页
                      </Button>
                    </>
                  )}
                </div>

                {rowProgress?.status === "downloading" && (
                  <div style={{ marginTop: 8, maxWidth: 380 }}>
                    <Progress
                      percent={total ? percent : 0}
                      size="small"
                      status="active"
                      showInfo={total !== null}
                      format={(value) => `${value ?? 0}%`}
                    />
                    <div style={{ fontSize: 11, color: "var(--ant-color-text-tertiary, #999)" }}>
                      {formatBytes(rowProgress.downloaded)}
                      {total !== null ? ` / ${formatBytes(total)}` : ""}
                    </div>
                  </div>
                )}

                {rowProgress?.status === "installing" && (
                  <div style={{ marginTop: 8, maxWidth: 380 }}>
                    <Progress percent={100} size="small" status="active" showInfo={false} />
                    <div style={{ fontSize: 11, color: "var(--ant-color-text-tertiary, #999)" }}>
                      正在安装引擎文件…
                    </div>
                  </div>
                )}

                {rowProgress?.status === "error" && (
                  <div
                    role="alert"
                    style={{
                      marginTop: 6,
                      fontSize: 12,
                      color: "var(--ant-color-error, #ff4d4f)",
                    }}
                  >
                    下载失败：{rowProgress.error || "未知错误"}
                  </div>
                )}

                {rowProgress?.status === "cancelled" && (
                  <div style={{ marginTop: 6, fontSize: 12, color: "var(--ant-color-text-tertiary, #999)" }}>
                    下载已取消
                  </div>
                )}
              </div>

              <div style={{ flexShrink: 0, paddingTop: 1 }}>
                {renderAction(engine, rowProgress)}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
