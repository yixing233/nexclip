import { useCallback, useEffect, useRef, useState } from "react";
import { Tooltip } from "antd";
import { Icon, type IconName } from "../icons";
import { FileTypeIcon } from "../components/FileTypeIcon";
import {
  hideToast, listLinkBrowsers, openLinkInBrowser, smartExec,
  type LinkBrowser, type SmartAction, type SmartActionSpec,
} from "../ipc/chat";
import { imageSrc } from "../ipc/history";
import { subscribeEvent } from "../ipc/events";
import {
  DEFAULT_TOAST_SECONDS,
  readToastDurations,
  subscribeToastDurations,
  toastDurationMs,
  type ToastDurationsMap,
} from "../utils/toastDurations";
import { useTextOverflow } from "../utils/useTextOverflow";
import "./LinkToast.css";

type ActionRole = "primary" | "secondary" | `browser:${string}`;

function BrowserIcon({ browser }: { browser: LinkBrowser }) {
  const [failed, setFailed] = useState(false);
  return browser.icon && !failed
    ? <img src={imageSrc(browser.icon)} alt="" width={20} height={20} draggable={false} onError={() => setFailed(true)} />
    : <Icon name="globe" size={18} />;
}

interface ActiveCard {
  action: SmartAction;
  revision: number;
  durationMs: number;
  error: string | null;
}

interface PendingAction {
  revision: number;
  role: ActionRole;
}

function actionLabel(spec: SmartActionSpec, action: SmartAction): string {
  switch (spec.kind) {
    case "open_url":
      return action.kind === "netdisk" ? "打开网盘" : "打开链接";
    case "open_path":
    case "locate_path":
      return "打开所在位置";
    case "open_file":
      return "打开文件";
    case "open_terminal":
      return "终端";
    case "copy_text":
      return "复制";
    case "open_netdisk":
    case "open_netdisk_client":
      return "打开网盘";
    default:
      return action.kind === "netdisk" || spec.kind.toLowerCase().includes("netdisk")
        ? "打开网盘"
        : "执行";
  }
}

function primaryLabel(spec: SmartActionSpec, action: SmartAction): string {
  if (spec.kind === "copy_text") {
    return spec.arg.slice(0, 18) || "复制";
  }
  return actionLabel(spec, action);
}

function secondaryLabel(spec: SmartActionSpec, action: SmartAction): string {
  return actionLabel(spec, action);
}

function actionIcon(spec: SmartActionSpec, action: SmartAction): IconName {
  if (spec.kind === "copy_text") return "copy";
  if (spec.kind === "open_path" || spec.kind === "locate_path") return "folderOpen";
  if (
    spec.kind === "open_netdisk" ||
    spec.kind === "open_netdisk_client" ||
    action.kind === "netdisk" ||
    spec.kind.toLowerCase().includes("netdisk")
  ) {
    return "globe";
  }
  return "externalLink";
}

function formatError(error: unknown): string {
  let message = "";
  if (error instanceof Error) {
    message = error.message;
  } else if (typeof error === "string") {
    message = error;
  } else if (error && typeof error === "object" && "message" in error) {
    message = String((error as { message?: unknown }).message ?? "");
  } else if (error != null) {
    message = String(error);
  }
  return message.replace(/^Error:\s*/i, "").trim() || "未知错误";
}

/// 智能直达卡片:右下角非激活窗口,按识别类型独立倒计时。
export default function LinkToast() {
  const [initialDurations] = useState(readToastDurations);
  const durationsRef = useRef<ToastDurationsMap>(initialDurations);
  const [card, setCard] = useState<ActiveCard | null>(null);
  const [displaySeconds, setDisplaySeconds] = useState(DEFAULT_TOAST_SECONDS);
  const [hovered, setHovered] = useState(false);
  const [focusedWithin, setFocusedWithin] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [browsers, setBrowsers] = useState<LinkBrowser[]>([]);
  const refreshBrowsersAt = useRef(0);

  const cardRef = useRef<ActiveCard | null>(null);
  const pendingRef = useRef<PendingAction | null>(null);
  const remainingRef = useRef(DEFAULT_TOAST_SECONDS * 1000);
  const activeRevisionRef = useRef(0);
  const closingRevisionsRef = useRef(new Set<number>());
  const progressRef = useRef<HTMLSpanElement>(null);

  const assignPending = useCallback((next: PendingAction | null) => {
    pendingRef.current = next;
    setPending(next);
  }, []);

  const paintProgress = useCallback((remaining = remainingRef.current) => {
    const active = cardRef.current;
    const progress = progressRef.current;
    if (!active || !progress) return;
    const ratio = active.durationMs > 0
      ? Math.max(0, Math.min(1, remaining / active.durationMs))
      : 0;
    progress.style.transform = `scaleX(${ratio})`;
  }, []);

  const closeCard = useCallback(async (revision: number) => {
    if (
      activeRevisionRef.current !== revision ||
      closingRevisionsRef.current.has(revision)
    ) {
      return;
    }
    closingRevisionsRef.current.add(revision);
    let hideFailed = false;
    try {
      await hideToast(revision);
    } catch (error) {
      hideFailed = true;
      if (activeRevisionRef.current === revision && cardRef.current?.revision === revision) {
        const failed: ActiveCard = {
          ...cardRef.current,
          error: `关闭卡片失败：${formatError(error)}`,
        };
        cardRef.current = failed;
        setCard(failed);
        if (pendingRef.current?.revision === revision) assignPending(null);
      }
    } finally {
      closingRevisionsRef.current.delete(revision);
    }
    if (hideFailed) return;

    if (activeRevisionRef.current === revision) {
      activeRevisionRef.current = 0;
      cardRef.current = null;
      assignPending(null);
      setCard(null);
      setHovered(false);
      setFocusedWithin(false);
    }
  }, [assignPending]);

  const { ref: subtitleRef, truncated: subtitleTruncated } = useTextOverflow<HTMLDivElement>(
    card?.action.subtitle ?? "",
  );

  useEffect(() => subscribeEvent<SmartAction & { toastRevision: number }>("smart-action", ({ payload }) => {
    const revision = payload.toastRevision;
    activeRevisionRef.current = revision;
    const durationMs = toastDurationMs(payload.kind, durationsRef.current);
    remainingRef.current = durationMs;
    const next: ActiveCard = {
      action: payload,
      revision,
      durationMs,
      error: null,
    };
    cardRef.current = next;
    setCard(next);
    setDisplaySeconds(Math.max(1, Math.ceil(durationMs / 1000)));
    assignPending(null);
    // Intentionally keep hovered state: replacing a card under the pointer stays paused.
  }), [assignPending]);

  useEffect(() => subscribeToastDurations((nextDurations) => {
    durationsRef.current = nextDurations;
    const active = cardRef.current;
    if (!active) return;
    const nextDurationMs = toastDurationMs(active.action.kind, nextDurations);
    if (nextDurationMs === active.durationMs) return;
    const ratio = active.durationMs > 0
      ? Math.max(0, Math.min(1, remainingRef.current / active.durationMs))
      : 1;
    const nextRemaining = Math.max(0, Math.round(nextDurationMs * ratio));
    remainingRef.current = nextRemaining;
    const updated: ActiveCard = { ...active, durationMs: nextDurationMs };
    cardRef.current = updated;
    setCard(updated);
    setDisplaySeconds(Math.ceil(nextRemaining / 1000));
    paintProgress(nextRemaining);
  }), [paintProgress]);

  const busyRole = card && pending?.revision === card.revision ? pending.role : null;
  const paused = hovered || focusedWithin || busyRole != null;
  const activeRevision = card?.revision ?? 0;
  const isWebLink = card?.action.kind === "url" && card.action.primary.kind === "open_url";

  useEffect(() => {
    if (!isWebLink || Date.now() < refreshBrowsersAt.current) return;
    // The toast window stays mounted between copies. Share one lookup across rapid replacements.
    refreshBrowsersAt.current = Infinity;
    void listLinkBrowsers().then((items) => {
      setBrowsers(items);
      refreshBrowsersAt.current = Date.now() + 60_000;
    }).catch(() => {
      setBrowsers([]);
      refreshBrowsersAt.current = Date.now() + 5_000;
    });
  }, [isWebLink, activeRevision]);

  useEffect(() => {
    if (!activeRevision) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        void closeCard(activeRevision);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeRevision, closeCard]);

  useEffect(() => {
    if (!activeRevision || paused) return;
    let frame = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const delta = Math.max(0, now - last);
      last = now;
      remainingRef.current = Math.max(0, remainingRef.current - delta);
      paintProgress();
      const seconds = Math.ceil(remainingRef.current / 1000);
      setDisplaySeconds((previous) => (previous === seconds ? previous : seconds));
      if (remainingRef.current <= 0) {
        void closeCard(activeRevision);
        return;
      }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [activeRevision, paused, closeCard, paintProgress]);

  const runAction = async (role: ActionRole) => {
    const active = cardRef.current;
    if (
      !active || active.revision !== card?.revision ||
      activeRevisionRef.current !== active.revision ||
      pendingRef.current?.revision === active.revision
    ) {
      return;
    }
    const revision = active.revision;
    assignPending({ revision, role });
    if (active.error) {
      const cleared: ActiveCard = { ...active, error: null };
      cardRef.current = cleared;
      setCard(cleared);
    }

    try {
      if (role === "primary" || role === "secondary") {
        await smartExec(active.action[role]!);
      } else {
        await openLinkInBrowser(role.slice("browser:".length), revision);
      }
    } catch (error) {
      if (role.startsWith("browser:")) refreshBrowsersAt.current = 0;
      if (activeRevisionRef.current !== revision || cardRef.current?.revision !== revision) {
        return;
      }
      const current = cardRef.current;
      remainingRef.current = current.durationMs;
      const failed: ActiveCard = {
        ...current,
        error: `操作失败：${formatError(error)}`,
      };
      cardRef.current = failed;
      setCard(failed);
      setDisplaySeconds(Math.ceil(current.durationMs / 1000));
      paintProgress(current.durationMs);
      if (pendingRef.current?.revision === revision) assignPending(null);
      return;
    }

    if (activeRevisionRef.current !== revision) return;
    await closeCard(revision);
  };

  if (!card) return null;

  const { action } = card;
  const secondary = action.secondary;
  const isColor = action.previewColor != null;
  const progressRatio = card.durationMs > 0
    ? Math.max(0, Math.min(1, remainingRef.current / card.durationMs))
    : 0;

  return (
    <div
      className={`link-toast${paused ? " is-paused" : ""}`}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocusedWithin(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setFocusedWithin(false);
        }
      }}
      aria-busy={busyRole != null}
    >
      <div className="link-toast-header">
        {isColor && (
          <span
            className="link-toast-color-dot"
            style={{ background: action.previewColor! }}
            aria-hidden="true"
          />
        )}
        <span className="link-toast-title" title={action.title}>{action.title}</span>
        <span
          className={`link-toast-countdown${paused ? " is-paused" : ""}`}
          title={
            hovered
              ? "悬停已暂停，移开后继续"
              : focusedWithin
                ? "键盘聚焦已暂停，移出后继续"
                : busyRole != null
                  ? "操作处理中，倒计时已暂停"
                  : "自动关闭倒计时"
          }
          aria-label={`剩余 ${displaySeconds} 秒${paused ? "，倒计时已暂停" : ""}`}
        >
          {displaySeconds}s
        </span>
        <button
          type="button"
          className="link-toast-close"
          aria-label="关闭智能直达卡片"
          onClick={() => void closeCard(card.revision)}
        >
          <Icon name="x" size={14} />
        </button>
      </div>

      <Tooltip title={subtitleTruncated ? action.subtitle : null} mouseEnterDelay={0.4}>
        <div ref={subtitleRef} className="link-toast-subtitle">{action.subtitle}</div>
      </Tooltip>

      {isColor && (
        <div className="link-toast-color-formats">
          {[action.hexColor, action.rgbColor, action.hslColor].map((value, index) => (
            value ? (
              <span key={index} title={value}>{value}</span>
            ) : null
          ))}
        </div>
      )}

      {action.extractionCode && (
        <div className="link-toast-extraction">
          <span>提取码</span>
          <strong>{action.extractionCode}</strong>
        </div>
      )}

      {card.error && (
        <div className="link-toast-error" role="alert" title={card.error}>
          {card.error}
        </div>
      )}

      <div className="link-toast-actions">
        {isWebLink && browsers.length > 0 && (
          <div className="link-toast-browsers" role="group" aria-label="选择浏览器"
            onWheel={(event) => {
              if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY;
            }}
          >
            {browsers.map((browser) => {
              const label = `使用 ${browser.name} 打开${browser.isDefault ? "（默认）" : ""}`;
              const role = `browser:${browser.id}` as const;
              return (
                <Tooltip key={browser.id} title={label} placement="top" mouseEnterDelay={0.3}>
                  <button type="button" className="link-toast-browser"
                    aria-label={label} aria-busy={busyRole === role} disabled={busyRole != null}
                    onClick={() => void runAction(role)}
                  >
                    {busyRole === role
                      ? <Icon name="spinner" size={16} className="link-toast-spin" />
                      : <BrowserIcon key={browser.icon} browser={browser} />}
                  </button>
                </Tooltip>
              );
            })}
          </div>
        )}
        <button
          type="button"
          className="link-toast-action link-toast-primary"
          disabled={busyRole != null}
          aria-busy={busyRole === "primary"}
          onClick={() => void runAction("primary")}
        >
          {busyRole === "primary" ? (
            <Icon name="spinner" size={13} className="link-toast-spin" />
          ) : (
            <Icon name={actionIcon(action.primary, action)} size={13} />
          )}
          <span className="link-toast-action-label">
            {primaryLabel(action.primary, action)}
          </span>
        </button>
        {secondary && (
          <button
            type="button"
            className="link-toast-action link-toast-secondary"
            disabled={busyRole != null}
            aria-busy={busyRole === "secondary"}
            onClick={() => void runAction("secondary")}
          >
            {busyRole === "secondary" ? (
              <Icon name="spinner" size={12} className="link-toast-spin" />
            ) : secondary.kind === "open_file" ? (
              <FileTypeIcon fileName={secondary.arg} size={16} />
            ) : (
              <Icon name={actionIcon(secondary, action)} size={12} />
            )}
            <span className="link-toast-action-label">
              {secondaryLabel(secondary, action)}
            </span>
          </button>
        )}
      </div>

      <div className="link-toast-progress" aria-hidden="true">
        <span ref={progressRef} style={{ transform: `scaleX(${progressRatio})` }} />
      </div>
    </div>
  );
}
