import type { HistoryItem } from "../ipc/history";

export interface ScrollBookmark {
  top: number;
  count: number;
  anchorId?: string;
  anchorIndex?: number;
  anchorOffset?: number;
}

export interface VirtualLayout {
  ids: number[];
  starts: number[];
  sizes: number[];
  total: number;
  indexById: Map<number, number>;
}

export interface TextMetrics {
  lines: number;
  characters: number;
}

export type CodeTokenKind =
  | "plain"
  | "comment"
  | "string"
  | "number"
  | "keyword"
  | "literal"
  | "tag"
  | "punct";

export interface CodeToken {
  kind: CodeTokenKind;
  value: string;
}

const VIRTUAL_OVERSCAN = 4;
const CODE_KEYWORDS = new Set([
  "abstract", "as", "async", "await", "break", "case", "catch", "class", "const",
  "continue", "def", "default", "delete", "do", "else", "enum", "export", "extends",
  "false", "finally", "fn", "for", "from", "function", "if", "impl", "import", "in",
  "interface", "let", "match", "mod", "mut", "new", "None", "null", "of", "package",
  "private", "protected", "pub", "public", "return", "self", "static", "struct",
  "super", "switch", "this", "throw", "trait", "true", "try", "type", "typeof",
  "undefined", "use", "var", "void", "while", "yield",
]);
const CODE_LITERALS = new Set(["true", "false", "null", "undefined", "None", "True", "False"]);
const CODE_TOKEN_RE = /(\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|#(?:[ \t]*(?:include|define|if|ifdef|ifndef|endif|pragma)\b[^\r\n]*|[^\r\n]*)|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|<\/?[A-Za-z][\w.:-]*|\b(?:0[xX][\da-fA-F]+|\d+(?:\.\d+)?)\b|\b[A-Za-z_$][\w$]*\b|=>|===|!==|==|!=|<=|>=|&&|\|\||\?\?|[{}[\]()])/g;

// Entry entrance animations translate the card without changing its layout position.
function entryTop(node: HTMLElement): number {
  const transform = getComputedStyle(node).transform;
  const translation = transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42;
  return node.getBoundingClientRect().top - translation;
}

export function captureBookmark(el: HTMLElement | null, count: number): ScrollBookmark {
  if (!el) return { top: 0, count };
  const top = el.getBoundingClientRect().top;
  const anchor = Array.from(el.querySelectorAll<HTMLElement>("[data-id]"))
    .find((node) => entryTop(node) + node.offsetHeight > top);
  const virtualIndex = anchor?.closest<HTMLElement>("[data-virtual-index]")?.dataset.virtualIndex;
  const parsedIndex = virtualIndex == null ? Number.NaN : Number(virtualIndex);
  return {
    top: el.scrollTop,
    count,
    anchorId: anchor?.dataset.id,
    anchorIndex: Number.isFinite(parsedIndex) ? parsedIndex : undefined,
    anchorOffset: anchor ? entryTop(anchor) - top : undefined,
  };
}

export function restoreBookmark(el: HTMLElement | null, saved: ScrollBookmark) {
  if (!el) return;
  const anchor = saved.anchorId
    ? el.querySelector<HTMLElement>(`[data-id="${saved.anchorId}"]`) : null;
  el.scrollTop = anchor && saved.anchorOffset != null
    ? el.scrollTop + entryTop(anchor) - el.getBoundingClientRect().top - saved.anchorOffset
    : saved.top;
}

export function estimateHistoryEntryHeight(item: HistoryItem): number {
  if (item.entryType === "Image") {
    return item.imagePath || item.imageRef ? 166 : item.oversized ? 84 : 65;
  }
  if (item.entryType === "File") return 81;
  return 65;
}

export function buildHistoryLayout(
  items: HistoryItem[],
  measurements: ReadonlyMap<number, number>,
): VirtualLayout {
  const ids: number[] = [];
  const starts: number[] = [];
  const sizes: number[] = [];
  const indexById = new Map<number, number>();
  let total = 0;

  items.forEach((item, index) => {
    const measured = measurements.get(item.id);
    const size = Math.max(24, Math.ceil(measured ?? estimateHistoryEntryHeight(item)));
    ids.push(item.id);
    starts.push(total);
    sizes.push(size);
    indexById.set(item.id, index);
    total += size;
  });

  return { ids, starts, sizes, total, indexById };
}

export function findVirtualRange(
  layout: VirtualLayout,
  scrollTop: number,
  viewportHeight: number,
  overscan = VIRTUAL_OVERSCAN,
) {
  const count = layout.ids.length;
  if (count === 0) return { start: 0, end: 0 };
  if (viewportHeight <= 0) {
    return { start: 0, end: Math.min(count, overscan * 2 + 8) };
  }

  let low = 0;
  let high = count;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (layout.starts[mid] + layout.sizes[mid] <= scrollTop) low = mid + 1;
    else high = mid;
  }
  const firstVisible = low;

  const viewportBottom = scrollTop + viewportHeight;
  low = firstVisible;
  high = count;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (layout.starts[mid] < viewportBottom) low = mid + 1;
    else high = mid;
  }
  const lastVisible = low;

  return {
    start: Math.max(0, firstVisible - overscan),
    end: Math.min(count, lastVisible + overscan),
  };
}

export function restoreVirtualBookmark(
  el: HTMLElement | null,
  layout: VirtualLayout,
  saved: ScrollBookmark,
) {
  if (!el) return;
  const anchorId = saved.anchorId == null ? Number.NaN : Number(saved.anchorId);
  let index = Number.isFinite(anchorId) ? layout.indexById.get(anchorId) : undefined;
  if (index == null && saved.anchorIndex != null && saved.anchorIndex >= 0
    && saved.anchorIndex < layout.ids.length) {
    index = saved.anchorIndex;
  }
  el.scrollTop = index != null && saved.anchorOffset != null
    ? layout.starts[index] - saved.anchorOffset
    : saved.top;
}

export function measureText(text: string): TextMetrics {
  if (!text) return { lines: 0, characters: 0 };
  return {
    lines: text.split(/\r\n|\r|\n/).length,
    characters: Array.from(text).length,
  };
}

function languageDisplayName(value: string): string {
  const key = value.toLowerCase();
  const aliases: Record<string, string> = {
    c: "C", cc: "C++", cpp: "C++", cs: "C#", css: "CSS", go: "Go",
    html: "HTML", java: "Java", js: "JavaScript", javascript: "JavaScript",
    json: "JSON", jsx: "JavaScript", md: "Markdown", php: "PHP",
    py: "Python", python: "Python", rb: "Ruby", rs: "Rust", rust: "Rust",
    sh: "Shell", shell: "Shell", sql: "SQL", ts: "TypeScript", tsx: "TypeScript",
    typescript: "TypeScript", xml: "XML", yaml: "YAML", yml: "YAML",
  };
  return aliases[key] ?? value.toUpperCase();
}

export function detectCodeLanguage(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const fenced = trimmed.match(/^```([\w+-]*)[^\n]*\n([\s\S]*?)\n?```$/);
  const body = (fenced ? fenced[2] : trimmed).trim();
  if (fenced?.[1]) return languageDisplayName(fenced[1]);
  if (!body) return null;

  if ((body.startsWith("{") || body.startsWith("[")) && body.length < 500_000) {
    try {
      const parsed = JSON.parse(body);
      if (parsed && typeof parsed === "object") return "JSON";
    } catch {
      // Not valid JSON; continue with language heuristics.
    }
  }

  if (/^#!.*\b(?:ba|z|k)?sh\b|^#!.*\b(?:python|node|pwsh|powershell)\b/m.test(body)) return "Shell";
  if (/^<!doctype html\b|<\/?html\b/i.test(body)
    || (/<\/?[a-z][\w:-]*(?:\s[^<>]*)?>/i.test(body)
      && (body.match(/<\/?[a-z][\w:-]*(?:\s[^<>]*)?>/gi)?.length ?? 0) >= 2)) return "HTML";
  if (/^\s*(?:\.?[\w-]+\s*\{[\s\S]*?[\w-]+\s*:\s*[^;{}]+;)/m.test(body)) return "CSS";
  if (/\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE)\b/i.test(body)
    && /\b(?:FROM|WHERE|VALUES|SET|TABLE)\b/i.test(body)) return "SQL";
  if (/(?:^|\n)\s*(?:pub\s+)?fn\s+\w+\s*\(|\blet\s+mut\b|\buse\s+\w+::/m.test(body)) return "Rust";
  if (/(?:^|\n)\s*(?:async\s+)?def\s+\w+\s*\(|^\s*from\s+\w+\s+import\b/m.test(body)
    && /:\s*(?:\r?\n|$)|[()[\]{}]/.test(body)) return "Python";
  if (/\b(?:interface|type)\s+\w+\b.*(?:=|extends)|\b(?:string|number|boolean|unknown|never)\b\s*[;,)\]}]=?/s.test(body)
    && /[{};=]/.test(body)) return "TypeScript";
  if (/\b(?:import|export|const|let|var|function|class)\b/.test(body) && /[{}();=]/.test(body)) {
    return "JavaScript";
  }

  const codeLines = body.split(/\r\n|\r|\n/).filter((line) => line.trim());
  const signals = codeLines.filter((line) =>
    /(?:[{};]|=>|^\s*(?:\/\/|#|\/\*|<\/?[a-z]))/i.test(line)).length;
  return signals >= 2 && /[{};]/.test(body) ? "代码" : null;
}

export function tokenizeCode(text: string): CodeToken[] {
  const tokens: CodeToken[] = [];
  let cursor = 0;
  CODE_TOKEN_RE.lastIndex = 0;

  const push = (kind: CodeTokenKind, value: string) => {
    if (!value) return;
    const previous = tokens[tokens.length - 1];
    if (previous?.kind === kind) previous.value += value;
    else tokens.push({ kind, value });
  };

  for (let match = CODE_TOKEN_RE.exec(text); match; match = CODE_TOKEN_RE.exec(text)) {
    if (match.index > cursor) push("plain", text.slice(cursor, match.index));
    const value = match[0];
    let kind: CodeTokenKind = "plain";
    if (value.startsWith("//") || value.startsWith("/*") || value.startsWith("#")) kind = "comment";
    else if (/^["'`]/.test(value)) kind = "string";
    else if (/^<\/?[A-Za-z]/.test(value)) kind = "tag";
    else if (/^(?:0[xX][\da-fA-F]+|\d)/.test(value)) kind = "number";
    else if (CODE_KEYWORDS.has(value)) kind = CODE_LITERALS.has(value) ? "literal" : "keyword";
    else if (/^(?:=>|===|!==|==|!=|<=|>=|&&|\|\||\?\?|[{}[\]()])$/.test(value)) kind = "punct";
    push(kind, value);
    cursor = match.index + value.length;
  }
  if (cursor < text.length) push("plain", text.slice(cursor));
  return tokens.length > 0 ? tokens : [{ kind: "plain", value: text }];
}
