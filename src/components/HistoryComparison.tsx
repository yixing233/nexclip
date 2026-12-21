import { useMemo, useState } from "react";
import { Modal, Segmented } from "antd";
import "./HistoryComparison.css";

export interface HistoryComparisonProps {
  texts: [string, string];
  onClose: () => void;
}

type ViewMode = "diff" | "left" | "right";
type DiffKind = "equal" | "delete" | "insert";

interface DiffOp {
  kind: DiffKind;
  oldNo?: number;
  newNo?: number;
  text: string;
}

interface TextPart {
  text: string;
  changed: boolean;
}

interface ContextRow {
  kind: "context";
  oldNo: number;
  newNo: number;
  text: string;
}

interface ChangeRow {
  kind: "change";
  oldNo?: number;
  newNo?: number;
  oldParts?: TextPart[];
  newParts?: TextPart[];
}

interface GapRow {
  kind: "gap";
  count: number;
  omitted?: boolean;
}

type DisplayRow = ContextRow | ChangeRow | GapRow;

interface PreparedComparison {
  rows: DisplayRow[];
  deleted: number;
  added: number;
  identical: boolean;
  truncated: boolean;
  simplified: boolean;
  omittedRows: number;
}

const MAX_DIFF_CHARS = 80_000;
const MAX_DIFF_LINES = 800;
const MAX_LCS_CELLS = 360_000;
const MAX_RENDER_ROWS = 360;
const CONTEXT_LINES = 2;

function splitCappedLines(text: string): { lines: string[]; truncated: boolean } {
  const charCapped = text.length > MAX_DIFF_CHARS ? text.slice(0, MAX_DIFF_CHARS) : text;
  const lines = charCapped.split(/\r\n|\r|\n/);
  const truncated = text.length > charCapped.length || lines.length > MAX_DIFF_LINES;
  return {
    lines: lines.length > MAX_DIFF_LINES ? lines.slice(0, MAX_DIFF_LINES) : lines,
    truncated,
  };
}

function appendRangeOps(
  target: DiffOp[],
  oldLines: string[],
  newLines: string[],
  oldStart: number,
  newStart: number,
): boolean {
  const oldCount = oldLines.length;
  const newCount = newLines.length;
  if (oldCount === 0) {
    for (let index = 0; index < newCount; index++) {
      target.push({ kind: "insert", newNo: newStart + index, text: newLines[index] });
    }
    return false;
  }
  if (newCount === 0) {
    for (let index = 0; index < oldCount; index++) {
      target.push({ kind: "delete", oldNo: oldStart + index, text: oldLines[index] });
    }
    return false;
  }

  if (oldCount * newCount > MAX_LCS_CELLS) {
    const count = Math.max(oldCount, newCount);
    for (let index = 0; index < count; index++) {
      const oldText = index < oldCount ? oldLines[index] : undefined;
      const newText = index < newCount ? newLines[index] : undefined;
      if (oldText !== undefined && newText !== undefined && oldText === newText) {
        target.push({ kind: "equal", oldNo: oldStart + index, newNo: newStart + index, text: oldText });
      } else {
        if (oldText !== undefined) {
          target.push({ kind: "delete", oldNo: oldStart + index, text: oldText });
        }
        if (newText !== undefined) {
          target.push({ kind: "insert", newNo: newStart + index, text: newText });
        }
      }
    }
    return true;
  }

  const columns = newCount + 1;
  const lcs = new Uint32Array((oldCount + 1) * columns);
  for (let oldIndex = oldCount - 1; oldIndex >= 0; oldIndex--) {
    const row = oldIndex * columns;
    const nextRow = (oldIndex + 1) * columns;
    for (let newIndex = newCount - 1; newIndex >= 0; newIndex--) {
      lcs[row + newIndex] = oldLines[oldIndex] === newLines[newIndex]
        ? lcs[nextRow + newIndex + 1] + 1
        : Math.max(lcs[nextRow + newIndex], lcs[row + newIndex + 1]);
    }
  }

  let oldIndex = 0;
  let newIndex = 0;
  while (oldIndex < oldCount && newIndex < newCount) {
    if (oldLines[oldIndex] === newLines[newIndex]) {
      target.push({
        kind: "equal",
        oldNo: oldStart + oldIndex,
        newNo: newStart + newIndex,
        text: oldLines[oldIndex],
      });
      oldIndex++;
      newIndex++;
    } else if (lcs[(oldIndex + 1) * columns + newIndex] >= lcs[oldIndex * columns + newIndex + 1]) {
      target.push({ kind: "delete", oldNo: oldStart + oldIndex, text: oldLines[oldIndex] });
      oldIndex++;
    } else {
      target.push({ kind: "insert", newNo: newStart + newIndex, text: newLines[newIndex] });
      newIndex++;
    }
  }
  while (oldIndex < oldCount) {
    target.push({ kind: "delete", oldNo: oldStart + oldIndex, text: oldLines[oldIndex] });
    oldIndex++;
  }
  while (newIndex < newCount) {
    target.push({ kind: "insert", newNo: newStart + newIndex, text: newLines[newIndex] });
    newIndex++;
  }
  return false;
}

function buildLineOps(oldLines: string[], newLines: string[]): { ops: DiffOp[]; simplified: boolean } {
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffOp[] = [];
  for (let index = 0; index < prefix; index++) {
    ops.push({ kind: "equal", oldNo: index + 1, newNo: index + 1, text: oldLines[index] });
  }

  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddle = newLines.slice(prefix, newLines.length - suffix);
  const simplified = appendRangeOps(ops, oldMiddle, newMiddle, prefix + 1, prefix + 1);

  for (let index = 0; index < suffix; index++) {
    const oldIndex = oldLines.length - suffix + index;
    const newIndex = newLines.length - suffix + index;
    ops.push({ kind: "equal", oldNo: oldIndex + 1, newNo: newIndex + 1, text: oldLines[oldIndex] });
  }
  return { ops, simplified };
}

function inlineDiff(oldText: string, newText: string): { oldParts: TextPart[]; newParts: TextPart[] } {
  const oldChars = Array.from(oldText);
  const newChars = Array.from(newText);
  let prefix = 0;
  const maxPrefix = Math.min(oldChars.length, newChars.length);
  while (prefix < maxPrefix && oldChars[prefix] === newChars[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < oldChars.length - prefix
    && suffix < newChars.length - prefix
    && oldChars[oldChars.length - 1 - suffix] === newChars[newChars.length - 1 - suffix]
  ) {
    suffix++;
  }

  const parts = (chars: string[]): TextPart[] => {
    const result: TextPart[] = [];
    const prefixText = chars.slice(0, prefix).join("");
    const changedText = chars.slice(prefix, chars.length - suffix).join("");
    const suffixText = suffix > 0 ? chars.slice(chars.length - suffix).join("") : "";
    if (prefixText) result.push({ text: prefixText, changed: false });
    if (changedText) result.push({ text: changedText, changed: true });
    if (suffixText) result.push({ text: suffixText, changed: false });
    return result;
  };
  return { oldParts: parts(oldChars), newParts: parts(newChars) };
}

function pushContextRows(rows: DisplayRow[], ops: DiffOp[], start: number, end: number) {
  for (let index = start; index < end; index++) {
    const op = ops[index];
    if (op.kind === "equal" && op.oldNo !== undefined && op.newNo !== undefined) {
      rows.push({ kind: "context", oldNo: op.oldNo, newNo: op.newNo, text: op.text });
    }
  }
}

function buildDisplayRows(ops: DiffOp[]): { rows: DisplayRow[]; deleted: number; added: number; simplified: boolean } {
  let deleted = 0;
  let added = 0;
  let simplified = false;
  for (const op of ops) {
    if (op.kind === "delete") deleted++;
    else if (op.kind === "insert") added++;
  }
  if (deleted === 0 && added === 0) {
    return { rows: [], deleted, added, simplified };
  }

  const rows: DisplayRow[] = [];
  let index = 0;
  while (index < ops.length) {
    if (ops[index].kind === "equal") {
      let end = index + 1;
      while (end < ops.length && ops[end].kind === "equal") end++;
      const runLength = end - index;
      const hasPreviousChange = index > 0;
      const hasNextChange = end < ops.length;

      if (!hasPreviousChange) {
        const hidden = Math.max(0, runLength - CONTEXT_LINES);
        if (hidden > 0) rows.push({ kind: "gap", count: hidden });
        pushContextRows(rows, ops, index + hidden, end);
      } else if (!hasNextChange) {
        const visible = Math.min(CONTEXT_LINES, runLength);
        pushContextRows(rows, ops, index, index + visible);
        if (runLength > visible) rows.push({ kind: "gap", count: runLength - visible });
      } else if (runLength <= CONTEXT_LINES * 2 + 1) {
        pushContextRows(rows, ops, index, end);
      } else {
        pushContextRows(rows, ops, index, index + CONTEXT_LINES);
        rows.push({ kind: "gap", count: runLength - CONTEXT_LINES * 2 });
        pushContextRows(rows, ops, end - CONTEXT_LINES, end);
      }
      index = end;
      continue;
    }

    const deletes: DiffOp[] = [];
    const inserts: DiffOp[] = [];
    while (index < ops.length && ops[index].kind !== "equal") {
      if (ops[index].kind === "delete") deletes.push(ops[index]);
      else inserts.push(ops[index]);
      index++;
    }
    const count = Math.max(deletes.length, inserts.length);
    for (let changeIndex = 0; changeIndex < count; changeIndex++) {
      const oldOp = deletes[changeIndex];
      const newOp = inserts[changeIndex];
      if (oldOp && newOp) {
        const parts = inlineDiff(oldOp.text, newOp.text);
        rows.push({
          kind: "change",
          oldNo: oldOp.oldNo,
          newNo: newOp.newNo,
          oldParts: parts.oldParts,
          newParts: parts.newParts,
        });
      } else {
        rows.push({
          kind: "change",
          oldNo: oldOp?.oldNo,
          newNo: newOp?.newNo,
          oldParts: oldOp ? [{ text: oldOp.text, changed: true }] : undefined,
          newParts: newOp ? [{ text: newOp.text, changed: true }] : undefined,
        });
      }
    }
  }
  return { rows, deleted, added, simplified };
}

function prepareComparison(oldText: string, newText: string): PreparedComparison {
  const oldCapped = splitCappedLines(oldText);
  const newCapped = splitCappedLines(newText);
  const { ops, simplified: lcsSimplified } = buildLineOps(oldCapped.lines, newCapped.lines);
  const built = buildDisplayRows(ops);
  const omittedRows = Math.max(0, built.rows.length - MAX_RENDER_ROWS);
  const rows = omittedRows > 0
    ? [...built.rows.slice(0, MAX_RENDER_ROWS), { kind: "gap" as const, count: omittedRows, omitted: true }]
    : built.rows;
  return {
    rows,
    deleted: built.deleted,
    added: built.added,
    identical: built.deleted === 0 && built.added === 0,
    truncated: oldCapped.truncated || newCapped.truncated,
    simplified: lcsSimplified || built.simplified,
    omittedRows,
  };
}

function renderParts(parts: TextPart[] | undefined) {
  if (!parts || parts.length === 0) return "\u00a0";
  return parts.map((part, index) => (
    part.changed
      ? <mark key={index} className="history-compare-mark">{part.text}</mark>
      : <span key={index}>{part.text}</span>
  ));
}

function DiffLine({
  kind, oldNo, newNo, parts, plainText,
}: {
  kind: "context" | "delete" | "insert";
  oldNo?: number;
  newNo?: number;
  parts?: TextPart[];
  plainText?: string;
}) {
  const marker = kind === "delete" ? "−" : kind === "insert" ? "+" : " ";
  return (
    <div className={`history-compare-line is-${kind}`}>
      <span className="history-compare-gutter" aria-hidden="true">{oldNo ?? ""}</span>
      <span className="history-compare-gutter" aria-hidden="true">{newNo ?? ""}</span>
      <span className="history-compare-marker" aria-label={kind === "delete" ? "删除行" : kind === "insert" ? "新增行" : undefined}>
        {marker}
      </span>
      <code className="history-compare-code">
        {parts ? renderParts(parts) : (plainText || "\u00a0")}
      </code>
    </div>
  );
}

export default function HistoryComparison({ texts, onClose }: HistoryComparisonProps) {
  const [viewMode, setViewMode] = useState<ViewMode>("diff");
  const comparison = useMemo(() => prepareComparison(texts[0], texts[1]), [texts[0], texts[1]]);
  const originalIndex = viewMode === "right" ? 1 : 0;
  const originalText = texts[originalIndex];

  return (
    <Modal
      open
      centered
      width={760}
      footer={null}
      title="文本比较"
      destroyOnClose
      onCancel={onClose}
      rootClassName="history-compare-modal"
    >
      <div className="history-compare" data-history-comparison>
        <div className="history-compare-controls">
          <div className="history-compare-mode">
            <Segmented
              block
              size="small"
              value={viewMode}
              onChange={(value) => setViewMode(value as ViewMode)}
              options={[
                { label: "差异", value: "diff" },
                { label: "原文 1", value: "left" },
                { label: "原文 2", value: "right" },
              ]}
            />
          </div>
          {viewMode === "diff" && (
            <div className="history-compare-summary" aria-live="polite">
              {comparison.identical ? (
                <span className="history-compare-summary-ok">内容一致</span>
              ) : (
                <>
                  <span className="history-compare-count is-del">−{comparison.deleted}</span>
                  <span className="history-compare-count is-add">+{comparison.added}</span>
                </>
              )}
            </div>
          )}
        </div>

        {viewMode === "diff" && comparison.truncated && (
          <div className="history-compare-notice" role="status">
            差异计算限制为每侧前 {MAX_DIFF_LINES} 行 / {MAX_DIFF_CHARS.toLocaleString("zh-CN")} 字符，可切换到“原文 1 / 原文 2”查看完整内容。
          </div>
        )}
        {viewMode === "diff" && comparison.simplified && (
          <div className="history-compare-notice" role="status">
            文本差异较大，已改用按行顺序的简化比对。
          </div>
        )}

        {viewMode === "diff" ? (
          <div className="history-compare-viewport" role="region" aria-label="文本差异">
            {comparison.identical ? (
              <div className="history-compare-empty">
                两段文本内容一致
              </div>
            ) : (
              <div className="history-compare-rows" role="list">
                {comparison.rows.map((row, index) => {
                  if (row.kind === "gap") {
                    return (
                      <div key={`gap-${index}`} className="history-compare-gap" role="listitem">
                        {row.omitted
                          ? `其余 ${row.count} 行差异已省略，请切换原文查看`
                          : `省略 ${row.count} 行相同内容`}
                      </div>
                    );
                  }
                  if (row.kind === "context") {
                    return (
                      <div key={`context-${row.oldNo}-${index}`} role="listitem">
                        <DiffLine kind="context" oldNo={row.oldNo} newNo={row.newNo} plainText={row.text} />
                      </div>
                    );
                  }
                  return (
                    <div key={`change-${row.oldNo ?? "x"}-${row.newNo ?? "x"}-${index}`} className="history-compare-change" role="listitem">
                      {row.oldNo !== undefined && (
                        <DiffLine kind="delete" oldNo={row.oldNo} parts={row.oldParts} />
                      )}
                      {row.newNo !== undefined && (
                        <DiffLine kind="insert" newNo={row.newNo} parts={row.newParts} />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="history-compare-original-wrap">
            <div className="history-compare-original-meta">
              {viewMode === "left" ? "原文 1" : "原文 2"} · 完整内容 · {originalText.length.toLocaleString("zh-CN")} 字符
            </div>
            <textarea
              className="history-compare-original"
              aria-label={viewMode === "left" ? "原文 1 完整内容" : "原文 2 完整内容"}
              readOnly
              spellCheck={false}
              value={originalText}
              wrap="soft"
            />
          </div>
        )}
      </div>
    </Modal>
  );
}
