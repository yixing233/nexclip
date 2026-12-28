import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../icons";
import type { DownloadProgress } from "../ipc/ocr";
import { formatBytes } from "../ipc/settings";
import { placeSizePanel, SCREENSHOT_LAYOUT, type LayoutRect, type LayoutSize } from "../utils/screenshotLayout";
import "./FormulaCard.css";

export type LatexWrapMode = "raw" | "inline" | "block";

export function formatLatexOutput(latex: string, mode: LatexWrapMode): string {
  const trimmed = latex.trim();
  if (!trimmed) return "";
  if (mode === "inline") return `$${trimmed}$`;
  if (mode === "block") return `$$\n${trimmed}\n$$`;
  return trimmed;
}

export type FormulaState =
  | { status: "loading" }
  | { status: "not_installed"; downloadBytes: number | null }
  | { status: "success"; latex: string }
  | { status: "error"; error: string };

interface FormulaCardProps {
  state: FormulaState;
  selection: LayoutRect;
  bounds: LayoutSize;
  wrapMode: LatexWrapMode;
  copied: boolean;
  copyFailed: boolean;
  download: DownloadProgress | null;
  onChangeLatex: (value: string) => void;
  onChangeWrapMode: (mode: LatexWrapMode) => void;
  onCopy: () => void;
  onRetry: () => void;
  onStartDownload: () => void;
  onCancelDownload: () => void;
  onClose: () => void;
}

export function FormulaCard(props: FormulaCardProps) {
  const {
    state,
    selection,
    bounds,
    wrapMode,
    copied,
    copyFailed,
    download,
    onChangeLatex,
    onChangeWrapMode,
    onCopy,
    onRetry,
    onStartDownload,
    onCancelDownload,
    onClose,
  } = props;

  const card = useRef<HTMLDivElement>(null);
  const [katex, setKatex] = useState<typeof import("katex").default | null>(null);
  const width = Math.min(480, bounds.width - 2 * SCREENSHOT_LAYOUT.margin);
  const maxHeight = bounds.height - 2 * SCREENSHOT_LAYOUT.margin;
  useLayoutEffect(() => {
    const element = card.current!;
    const observer = new ResizeObserver(([entry]) => {
      const height = Math.ceil(entry.borderBoxSize[0].blockSize);
      const { x, y } = placeSizePanel(bounds, { width, height }, selection, []);
      element.style.transform = "translate(" + x + "px," + y + "px)";
    });
    observer.observe(element, { box: "border-box" });
    return () => observer.disconnect();
  }, [bounds.width, bounds.height, selection, width]);
  useEffect(() => {
    if (state.status !== "success" || katex) return;
    void Promise.all([import("katex"), import("katex/dist/katex.min.css")])
      .then(([module]) => setKatex(module.default))
      .catch(() => setKatex(null));
  }, [state.status, katex]);
  const renderedHtml = useMemo(() => {
    if (!katex || state.status !== "success" || !state.latex.trim()) return "";
    try {
      return katex.renderToString(state.latex.trim(), {
        displayMode: true,
        throwOnError: true,
        maxSize: 20,
        trust: false,
        strict: false,
      });
    } catch {
      return "";
    }
  }, [state, katex]);

  const isDownloading = download !== null && (download.status === "downloading" || download.status === "installing");
  const percent = download?.total && download.total > 0
    ? Math.max(0, Math.min(100, Math.round((download.downloaded / download.total) * 100)))
    : 0;

  return (
    <div
      ref={card}
      className="formula-card"
      data-screenshot-part="formula-card"
      style={{ left: 0, top: 0, width, maxHeight }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="formula-card-head">
        <span className="formula-card-title">
          <Icon name="formula" size={14} />
          <span>公式提取（LaTeX）</span>
        </span>
        <button
          type="button"
          className="formula-card-close"
          aria-label="关闭公式提取"
          title="返回选区（Esc）"
          onClick={onClose}
        >
          <Icon name="x" size={14} />
        </button>
      </div>

      <div className="formula-card-body">
        {state.status === "loading" && (
          <div className="formula-status-row" data-screenshot-part="formula-loading">
            <Icon name="spinner" size={15} className="spin" />
            <span>正在识别公式并生成 LaTeX…</span>
          </div>
        )}

        {state.status === "not_installed" && (
          <div data-screenshot-part="formula-install" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="formula-subtext">
              首次使用需下载 <strong>PP-FormulaNet_plus-S</strong>
              {state.downloadBytes ? `（${formatBytes(state.downloadBytes)}）` : ""}。下载完成后自动在本机识别当前选区。
            </div>
            {isDownloading ? (
              <>
                <div className="formula-progress-track">
                  <div
                    className="formula-progress-fill"
                    style={{ transform: `scaleX(${download?.status === "installing" ? 1 : percent / 100})` }}
                  />
                </div>
                <div className="formula-card-foot">
                  <span className="formula-subtext">
                    {download?.status === "installing"
                      ? "正在校验并安装模型…"
                      : `下载中 ${percent}%`}
                  </span>
                  <button type="button" className="formula-btn" onClick={onCancelDownload}>
                    取消下载
                  </button>
                </div>
              </>
            ) : (
              <div className="formula-card-foot">
                <span className="formula-subtext">
                  {download?.status === "error"
                    ? `下载失败：${download.error || "请重试"}`
                    : ""}
                </span>
                <button
                  type="button"
                  className="formula-btn primary"
                  data-screenshot-part="formula-download-btn"
                  onClick={onStartDownload}
                >
                  <Icon name="download" size={13} />
                  <span>下载模型并识别</span>
                </button>
              </div>
            )}
          </div>
        )}

        {state.status === "error" && (
          <div data-screenshot-part="formula-error" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="formula-error">{state.error}</div>
            <div className="formula-card-foot">
              <span className="formula-subtext">请确认选区包含清晰公式</span>
              <button type="button" className="formula-btn primary" onClick={onRetry}>
                <Icon name="refresh" size={13} />
                <span>重试</span>
              </button>
            </div>
          </div>
        )}

        {state.status === "success" && (
          <>
            {renderedHtml && (
              <div
                className="formula-preview"
                data-screenshot-part="formula-preview"
                dangerouslySetInnerHTML={{ __html: renderedHtml }}
              />
            )}
            {katex && !renderedHtml && state.latex.trim() && (
              <div className="formula-error">暂时无法预览，可编辑或复制 LaTeX 代码</div>
            )}
            <textarea
              className="formula-code"
              data-screenshot-part="formula-code"
              aria-label="LaTeX 代码"
              spellCheck={false}
              value={state.latex}
              onChange={(e) => onChangeLatex(e.target.value)}
            />
            <div className="formula-card-foot">
              <div className="formula-wrap-group" role="group" aria-label="LaTeX 包裹格式">
                {(
                  [
                    { id: "raw", label: "LaTeX" },
                    { id: "inline", label: "$...$" },
                    { id: "block", label: "$$...$$" },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={wrapMode === item.id}
                    data-screenshot-part={`formula-wrap-${item.id}`}
                    className={`formula-wrap-btn${wrapMode === item.id ? " is-active" : ""}`}
                    onClick={() => onChangeWrapMode(item.id)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              <div className="formula-actions">
                <button
                  type="button"
                  className={`formula-btn ${copied ? "copied" : "primary"}`}
                  data-screenshot-part="formula-copy"
                  disabled={!state.latex.trim()}
                  onClick={onCopy}
                >
                  <Icon name={copied ? "check" : "copy"} size={13} />
                  <span>{copyFailed ? "复制失败，重试" : copied ? "已复制" : "复制"}</span>
                </button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
