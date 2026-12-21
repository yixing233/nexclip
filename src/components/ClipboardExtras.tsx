import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { Button, InputNumber, Switch } from "antd";
import { subscribeEvent } from "../ipc/events";
import { Icon } from "../icons";

interface PrivacyStatus {
  monitorEnabled: boolean;
  captureEnabled: boolean;
  temporarilyPaused: boolean;
  pauseUntilEpochMs: number | null;
  remainingPauseSeconds: number;
  sensitiveClearEnabled: boolean;
  sensitiveClearDelaySeconds: number;
  sensitiveClearMinDelaySeconds: number;
  sensitiveClearMaxDelaySeconds: number;
}

const PAUSE_PRESETS = [
  { minutes: 1, label: "1 分钟" },
  { minutes: 5, label: "5 分钟" },
  { minutes: 15, label: "15 分钟" },
  { minutes: 30, label: "30 分钟" },
] as const;

const rowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 16,
  padding: "10px 0",
};

const descriptionStyle: CSSProperties = {
  marginTop: 2,
  color: "var(--ant-color-text-tertiary, #999)",
  fontSize: 11.5,
  lineHeight: 1.5,
};

function formatRemaining(seconds: number): string {
  const safe = Math.max(0, Math.ceil(seconds));
  if (safe < 60) return `${safe} 秒`;
  const minutes = Math.floor(safe / 60);
  const rest = safe % 60;
  return rest ? `${minutes} 分 ${rest} 秒` : `${minutes} 分钟`;
}

export default function ClipboardExtras() {
  const [status, setStatus] = useState<PrivacyStatus | null>(null);
  const [delayDraft, setDelayDraft] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now());
  const versionRef = useRef(0);
  const operationCountRef = useRef(0);
  const operationChainRef = useRef<Promise<void>>(Promise.resolve());

  const refresh = useCallback(async () => {
    if (!isTauri() || operationCountRef.current > 0) return;
    const version = ++versionRef.current;
    try {
      const next = await invoke<PrivacyStatus>("privacy_status");
      if (version !== versionRef.current) return;
      setStatus(next);
      if (next.temporarilyPaused) setNow(Date.now());
      setError("");
    } catch (reason) {
      if (version === versionRef.current) setError(String(reason));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const stopSettings = subscribeEvent("settings-changed", () => void refresh());
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      versionRef.current++;
      stopSettings();
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh]);

  useEffect(() => {
    if (!status?.temporarilyPaused) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (
        status.pauseUntilEpochMs != null
        && current >= status.pauseUntilEpochMs + 250
      ) {
        void refresh();
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [refresh, status?.pauseUntilEpochMs, status?.temporarilyPaused]);

  const execute = (kind: string, task: () => Promise<PrivacyStatus>): Promise<void> => {
    operationCountRef.current += 1;
    setBusy(kind);
    setError("");
    const version = ++versionRef.current;
    const run = operationChainRef.current.then(async () => {
      const next = await task();
      if (version !== versionRef.current) return;
      setStatus(next);
      if (next.temporarilyPaused) setNow(Date.now());
      if (kind === "sensitive") setDelayDraft(null);
    }).catch((reason) => {
      if (version === versionRef.current) setError(String(reason));
    }).finally(() => {
      operationCountRef.current -= 1;
      if (operationCountRef.current === 0) setBusy(null);
    });
    operationChainRef.current = run.then(() => undefined);
    return run;
  };

  const pauseFor = (minutes: number) => execute(
    `pause-${minutes}`,
    () => invoke<PrivacyStatus>("privacy_pause_monitor", {
      durationSeconds: minutes * 60,
    }),
  );

  const resumeNow = () => execute(
    "resume",
    () => invoke<PrivacyStatus>("privacy_resume_monitor"),
  );

  const maxDelay = status?.sensitiveClearMaxDelaySeconds ?? 600;
  const minDelay = status?.sensitiveClearMinDelaySeconds ?? 5;
  const delayValue = delayDraft ?? status?.sensitiveClearDelaySeconds ?? 30;
  const normalizedDelay = () => Math.min(maxDelay, Math.max(minDelay, Math.round(delayValue)));

  const saveSensitiveClear = (enabled: boolean, delay = normalizedDelay()) => execute(
    "sensitive",
    () => invoke<PrivacyStatus>("privacy_set_sensitive_clear", {
      enabled,
      delaySeconds: delay,
    }),
  );

  const remainingSeconds = status?.temporarilyPaused
    ? Math.max(0, (status.pauseUntilEpochMs ?? now) - now) / 1000
    : 0;
  const permanentlyOff = status != null && !status.monitorEnabled;
  const pauseDisabled = !status || busy != null || permanentlyOff;

  return (
    <div>
      <div className="settings-row" style={rowStyle}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13.5, color: "var(--ant-color-text, #333)" }}>
            临时暂停监听
          </div>
          <div style={descriptionStyle}>
            {permanentlyOff
              ? "监听已永久关闭，临时暂停不会重新开启监听"
              : status?.temporarilyPaused
                ? `暂停中，${formatRemaining(remainingSeconds || status.remainingPauseSeconds)}后自动恢复`
                : "暂停期间复制的内容不会入库，到期自动恢复监听"}
          </div>
        </div>
        <div style={{
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "flex-end",
          gap: 6,
          flexShrink: 0,
          maxWidth: 330,
        }}>
          {status?.temporarilyPaused ? (
            <Button
              size="small"
              type="primary"
              icon={<Icon name="check" size={13} />}
              loading={busy === "resume"}
              disabled={busy != null && busy !== "resume"}
              onClick={() => void resumeNow()}
            >
              立即恢复
            </Button>
          ) : PAUSE_PRESETS.map((preset) => (
            <Button
              key={preset.minutes}
              size="small"
              disabled={pauseDisabled}
              loading={busy === `pause-${preset.minutes}`}
              onClick={() => void pauseFor(preset.minutes)}
            >
              {preset.label}
            </Button>
          ))}
        </div>
      </div>

      <div className="settings-row" style={rowStyle}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 13.5, color: "var(--ant-color-text, #333)" }}>
            敏感内容定时清除
          </div>
          <div style={descriptionStyle}>
            识别验证码或密码后，剪贴板未变化时自动清空
          </div>
        </div>
        <div style={{
          display: "flex",
          alignItems: "center",
          gap: 10,
          flexShrink: 0,
        }}>
          <InputNumber
            className="sensitive-clear-delay"
            size="small"
            min={minDelay}
            max={maxDelay}
            precision={0}
            step={5}
            value={delayValue}
            addonAfter="秒"
            disabled={!status || busy != null}
            aria-label="敏感内容定时清除延迟（秒）"
            onChange={(value) => {
              if (typeof value === "number") setDelayDraft(value);
            }}
            onBlur={() => {
              if (!status) return;
              const next = normalizedDelay();
              if (next !== status.sensitiveClearDelaySeconds) {
                void saveSensitiveClear(status.sensitiveClearEnabled, next);
              } else {
                setDelayDraft(null);
              }
            }}
            onPressEnter={() => {
              if (!status) return;
              const next = normalizedDelay();
              void saveSensitiveClear(status.sensitiveClearEnabled, next);
            }}
          />
          <Switch
            size="small"
            checked={status?.sensitiveClearEnabled ?? false}
            disabled={!status || busy != null}
            aria-label="启用敏感内容定时清除"
            onChange={(checked) => void saveSensitiveClear(checked)}
          />
        </div>
      </div>

      {error && (
        <div
          role="alert"
          style={{
            padding: "6px 8px",
            borderRadius: 6,
            background: "var(--ant-color-error-bg, rgba(255,77,79,.09))",
            color: "var(--ant-color-error-text, #cf1322)",
            fontSize: 11.5,
          }}
        >
          {error}
        </div>
      )}
    </div>
  );
}
