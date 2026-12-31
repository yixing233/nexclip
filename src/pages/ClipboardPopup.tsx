import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import {
  Button, Checkbox, Dropdown, Empty, Image as AntImage, Input, Modal, Segmented, Select, Spin, Tooltip, message,
} from "antd";
import type { InputRef, MenuProps, TooltipProps } from "antd";
import { Icon } from "../icons";
import { FileTypeIcon } from "../components/FileTypeIcon";
import HistoryComparison from "../components/HistoryComparison";
import { OcrImage } from "../components/OcrLayer";
import { OcrEngineSwitcher } from "../components/OcrEngineSwitcher";
import type { OcrResult } from "../ipc/ocr";
import { HistoryImage, renderHistoryPreview } from "../components/HistoryImage";
import { HistoryVirtualList, type HistoryVirtualListHandle } from "../components/HistoryVirtualList";
import type { IconName } from "../icons";
import {
  copyItem, historyDeleteBatch, historyDetail, historyDragOut, historyEntryTags,
  historyKnownTags, historyOcr, historyQuery, historySetTags, historyImagePath,
  historyToggleStar, historyUndoDelete, historyUpdateRemark, historyUpdateText,
  imageSrc, pasteItem, pinHistoryItem, setPinned,
  type HistoryItem,
} from "../ipc/history";
import TransferChat from "./TransferChat";
import { smartDetect, smartExec, type SmartAction } from "../ipc/chat";
import { settingsGet } from "../ipc/settings";
import { DEFAULT_QUICK_ACTIONS, QUICK_ACTIONS, type QuickActionId } from "../utils/entryQuickActions";
import { subscribeAsync, subscribeEvent } from "../ipc/events";
import {
  captureBookmark, detectCodeLanguage, measureText, restoreBookmark, tokenizeCode,
  type CodeTokenKind, type ScrollBookmark,
} from "../utils/historyView";
import { useTextOverflow } from "../utils/useTextOverflow";
import {
  resolveArrowSelection,
  resolveDragHandleKeyAction,
  resolveEntryCardKeyAction,
  shouldWindowHandleEnterPaste,
} from "../utils/clipboardKeyboard";
import { defaultView, mainUiReady, saveMainView, type MainViewState } from "../ipc/lifecycle";

// 分类与旧版 SelectorBar 一致
const CATEGORIES = [
  { key: "all", label: "全部" },
  { key: "Text", label: "文本" },
  { key: "Image", label: "图片" },
  { key: "File", label: "文件" },
  { key: "url", label: "链接" },
  { key: "starred", label: "收藏" },
  { key: "chat", label: "互传" },
] as const;

type CategoryKey = (typeof CATEGORIES)[number]["key"];

/// 分类图标(窄宽度下 Segmented 收缩为纯图标)
const CATEGORY_ICONS: Record<CategoryKey, ReactNode> = {
  all: <Icon name="grid" size={14} />,
  Text: <Icon name="type" size={14} />,
  Image: <Icon name="image" size={14} />,
  File: <Icon name="file" size={14} />,
  url: <Icon name="link" size={14} />,
  chat: <Icon name="chat" size={14} />,
  starred: <Icon name="star" size={14} />,
};

/// 图标模式的容器宽度阈值:低于此值放不下 7 个文字标签
const SEG_ICON_MODE_WIDTH = 290;

/// 分页参数:每批条数;查询多取 1 条用于判断是否还有下一页
const PAGE_SIZE = 50;
/// 滚动到距底部多少像素时触发追加加载
const LOAD_MORE_THRESHOLD = 300;
/// 回到顶部按钮的"已下滚"判定阈值
const BACK_TOP_THRESHOLD = 300;
function normalizeTagList(tags: string[]): string[] {
  return [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))];
}

function smartActionLabel(spec: SmartAction["primary"], fallback: string, secondary = false): string {
  switch (spec.kind) {
    case "open_url":
      return secondary ? "打开链接" : "在浏览器中打开";
    case "open_netdisk":
      return "打开网盘";
    case "open_path":
    case "locate_path":
      return "打开所在位置";
    case "open_file":
      return "打开文件";
    case "open_terminal":
      return "在终端中打开";
    case "copy_text":
      return `${secondary ? "复制" : ""}${spec.arg.slice(0, secondary ? 16 : 20)}`;
    default:
      return secondary ? "打开链接" : fallback;
  }
}

interface TagEditorState {
  item: HistoryItem;
  tags: string[];
  loading: boolean;
  saving: boolean;
  error: string | null;
}

interface OcrState extends OcrResult {
  item: HistoryItem;
  loading: boolean;
  plain?: boolean;
  contrast?: boolean;
  error: string | null;
}

export default function ClipboardPopup({ initialView = defaultView, initialPinned = false }: {
  initialView?: MainViewState; initialPinned?: boolean;
}) {
  const [items, setItems] = useState<HistoryItem[]>([]);
  const [loading, setLoading] = useState(true);      // 首屏/切换分类
  const [loadingMore, setLoadingMore] = useState(false); // 追加分页
  const [hasMore, setHasMore] = useState(false);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [loadMoreRevision, setLoadMoreRevision] = useState(0);
  const [loadMoreRevisionKey, setLoadMoreRevisionKey] = useState("");
  const [queryError, setQueryError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [search, setSearch] = useState(initialView.search);
  const [category, setCategory] = useState<CategoryKey>(initialView.category as CategoryKey);
  const [pinned, setPinnedState] = useState(initialPinned);
  const pinnedRef = useRef(false);
  pinnedRef.current = pinned;
  const [selectedId, setSelectedId] = useState<number | null>(initialView.selectedId);
  const [showBackTop, setShowBackTop] = useState(false);
  const [rememberScroll, setRememberScroll] = useState(false);
  const [quickActions, setQuickActions] = useState<QuickActionId[]>(DEFAULT_QUICK_ACTIONS);
  const [knownTags, setKnownTags] = useState<string[]>([]);
  const [batchMode, setBatchMode] = useState(false);
  const [bulkSelectedIds, setBulkSelectedIds] = useState<Set<number>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState<"merge" | "compare" | "delete" | null>(null);
  const [undoDelete, setUndoDelete] = useState<{ token: string; ids: number[] } | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [entryTagsById, setEntryTagsById] = useState<Record<number, string[]>>({});
  const entryTagsRef = useRef<Record<number, string[]>>({});
  entryTagsRef.current = entryTagsById;
  const tagRequests = useRef(new Map<number, Promise<string[]>>());
  const tagEpoch = useRef(0);
  const [tagRevision, setTagRevision] = useState(0);
  const [tagEditor, setTagEditor] = useState<TagEditorState | null>(null);
  const [ocrState, setOcrState] = useState<OcrState | null>(null);
  const ocrRequest = useRef(0);
  const [ocrCopying, setOcrCopying] = useState(false);
  const [compareTexts, setCompareTexts] = useState<[string, string] | null>(null);
  const scrollMemo = useRef<Record<string, ScrollBookmark>>({
    [`${initialView.category}|${initialView.search}`]: initialView.scroll,
  });
  const queryKey = `${category}|${search}`;
  const queryKeyRef = useRef(queryKey);
  queryKeyRef.current = queryKey;
  const requestVersion = useRef(0);
  const loadedCount = useRef(0);
  const loadMoreAtBottomRef = useRef<() => void>(() => {});
  const handledLoadMoreRevision = useRef(0);
  const restoringScroll = useRef(false);
  const pendingRestore = useRef<{ key: string; version: number; bookmark: ScrollBookmark } | null>(null);
  const [segWidth, setSegWidth] = useState(0);
  const segRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<InputRef>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pendingFocusIdRef = useRef<number | null>(null);
  const virtualRef = useRef<HistoryVirtualListHandle>(null);
  const focusEntryCard = useCallback((id: number) => {
    const card = listRef.current?.querySelector<HTMLElement>(`.entry-card[data-id="${id}"]`);
    if (!card) return false;
    if (document.activeElement !== card) {
      card.focus({ preventScroll: true });
    }
    return true;
  }, []);
  const scrollBookmarkTimer = useRef<number | null>(null);
  const saveCurrentScrollBookmark = useCallback(() => {
    if (scrollBookmarkTimer.current != null) {
      window.clearTimeout(scrollBookmarkTimer.current);
      scrollBookmarkTimer.current = null;
    }
    if (!rememberScroll || category === "chat") return;
    const key = queryKeyRef.current;
    const bookmark = captureBookmark(listRef.current, loadedCount.current);
    scrollMemo.current[key] = bookmark;
    viewRef.current.scroll = bookmark;
  }, [rememberScroll, category]);
  const detailCache = useRef(new Map<number, HistoryItem>());
  const detailRequests = useRef(new Map<number, Promise<HistoryItem>>());
  const detailEpoch = useRef(0);
  const [detailRevision, setDetailRevision] = useState(0);
  const storageKeyRef = useRef<string | null>(null);
  const viewRef = useRef(initialView);
  viewRef.current = { search, category, selectedId, scroll: scrollMemo.current[queryKey] ?? { top: 0, count: PAGE_SIZE } };
  useEffect(() => { saveMainView(viewRef.current); }, [search, category, selectedId]);
  useEffect(() => () => {
    if (scrollBookmarkTimer.current != null) window.clearTimeout(scrollBookmarkTimer.current);
    saveMainView(viewRef.current);
  }, []);
  useEffect(() => {
    if (loading && category !== "chat") return;
    const list = listRef.current;
    // 首行正文中心：卡片边框和内边距 9 + 来源行 18 + 间距 4 + 半行文字 9。
    // 列表起点包含批量操作栏，避开卡片的入场动画和图片加载引起的高度变化。
    mainUiReady(category !== "chat" && list ? list.offsetTop + 40 : null);
  }, [loading, category, batchMode]);

  const invalidateDetails = useCallback(() => {
    detailEpoch.current += 1;
    detailCache.current.clear();
    detailRequests.current.clear();
    setDetailRevision((value) => value + 1);
  }, []);

  const invalidateTags = useCallback(() => {
    tagEpoch.current += 1;
    entryTagsRef.current = {};
    tagRequests.current.clear();
    setEntryTagsById({});
    setTagRevision((value) => value + 1);
  }, []);

  const loadDetail = useCallback((id: number) => {
    const cached = detailCache.current.get(id);
    if (cached) return Promise.resolve(cached);
    const pending = detailRequests.current.get(id);
    if (pending) return pending;
    const epoch = detailEpoch.current;
    let request: Promise<HistoryItem> | null = null;
    request = historyDetail(id).then((row) => {
      if (epoch === detailEpoch.current) detailCache.current.set(id, row);
      if (request && detailRequests.current.get(id) === request) detailRequests.current.delete(id);
      return row;
    }, (error) => {
      if (request && detailRequests.current.get(id) === request) detailRequests.current.delete(id);
      throw error;
    });
    detailRequests.current.set(id, request);
    return request;
  }, []);

  const loadEntryTags = useCallback((id: number, force = false) => {
    if (!force && Object.prototype.hasOwnProperty.call(entryTagsRef.current, id)) {
      return Promise.resolve(entryTagsRef.current[id] ?? []);
    }
    const pending = tagRequests.current.get(id);
    if (pending) return pending;
    const epoch = tagEpoch.current;
    let request: Promise<string[]> | null = null;
    request = historyEntryTags(id).then((tags) => {
      const normalized = normalizeTagList(tags);
      if (epoch !== tagEpoch.current) return [];
      entryTagsRef.current = { ...entryTagsRef.current, [id]: normalized };
      setEntryTagsById((current) => ({ ...current, [id]: normalized }));
      if (request && tagRequests.current.get(id) === request) tagRequests.current.delete(id);
      return normalized;
    }, (error) => {
      if (request && tagRequests.current.get(id) === request) tagRequests.current.delete(id);
      throw error;
    });
    tagRequests.current.set(id, request);
    return request;
  }, []);

  // 测量分类栏宽度 → 窄宽度切换图标模式
  useEffect(() => {
    const el = segRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width ?? 0;
      setSegWidth(Math.round(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 只应用最近一次读取的列表设置。
  useEffect(() => {
    let version = 0;
    const load = () => {
      const request = ++version;
      void settingsGet()
        .then((s) => {
          if (request !== version) return;
          setRememberScroll(s.rememberScrollPosition);
          setQuickActions(s.entryQuickActions);
          const storageKey = `${s.resolvedStorageDir || ""}|${s.storageDir || ""}`;
          const previousStorageKey = storageKeyRef.current;
          storageKeyRef.current = storageKey;
          if (previousStorageKey != null && previousStorageKey !== storageKey) {
            invalidateDetails();
            invalidateTags();
            setKnownTags([]);
            setTagEditor(null);
            setRetryNonce((value) => value + 1);
          }
        })
        .catch(() => {});
    };
    load();
    const stop = subscribeEvent("settings-changed", load);
    return () => { version++; stop(); };
  }, [invalidateDetails, invalidateTags]);

  const lastScrollTop = useRef(0);
  const fetchingMore = useRef(false);

  /// 分页查询:多取 1 条判断 hasMore,真实展示条数 = limit
  const fetchPage = useCallback(
    async (
      offset: number,
      append: boolean,
      limit = PAGE_SIZE,
      bookmark?: ScrollBookmark,
      version = requestVersion.current,
    ) => {
      const key = queryKey;
      if (category === "chat") return false;
      const rows = await historyQuery({
        search: search || null,
        entryType:
          category === "Text" || category === "Image" || category === "File"
            ? category
            : null,
        starredOnly: category === "starred",
        urlOnly: category === "url",
        limit: limit + 1,
        offset,
        summaries: true,
      });
      if (queryKeyRef.current !== key || requestVersion.current !== version) return false;
      setHasMore(rows.length > limit);
      const page = rows.slice(0, limit);
      loadedCount.current = offset + page.length;
      if (!append) pendingRestore.current = { key, version, bookmark: bookmark ?? { top: 0, count: limit } };
      setItems((prev) => append
        ? [...prev, ...page.filter((item) => !prev.some((old) => old.id === item.id))] : page);
      setQueryError(null);
      return true;
    },
    [queryKey, search, category],
  );

  useLayoutEffect(() => {
    const pending = pendingRestore.current;
    if (!pending || loading) return;
    pendingRestore.current = null;
    if (pending.key !== queryKeyRef.current || pending.version !== requestVersion.current) return;
    if (virtualRef.current) virtualRef.current.restoreBookmark(pending.bookmark);
    else restoreBookmark(listRef.current, pending.bookmark);
    lastScrollTop.current = listRef.current?.scrollTop ?? 0;
    const version = requestVersion.current;
    window.setTimeout(() => {
      if (version !== requestVersion.current) return;
      restoringScroll.current = false;
      lastScrollTop.current = listRef.current?.scrollTop ?? 0;
      window.requestAnimationFrame(() => {
        if (version === requestVersion.current) loadMoreAtBottomRef.current();
      });
    }, 0);
  }, [items, loading]);

  // 首屏 / 搜索 / 分类切换:重置分页并回到顶部
  useEffect(() => {
    let cancelled = false;
    const key = queryKey;
    const saved = rememberScroll ? scrollMemo.current[key] : undefined;
    const version = ++requestVersion.current;
    fetchingMore.current = false;
    setLoadingMore(false);
    setLoadMoreError(null);
    setQueryError(null);
    invalidateDetails();
    restoringScroll.current = true;
    setLoading(true);
    setShowBackTop(false);
    lastScrollTop.current = 0;
    if (listRef.current && !rememberScroll) listRef.current.scrollTop = 0;
    const t = window.setTimeout(async () => {
      try {
        const applied = await fetchPage(
          0,
          false,
          Math.max(PAGE_SIZE, saved?.count ?? 0),
          saved,
          version,
        );
        if (!cancelled && applied) {
          setLoading(false);
        }
      } catch (e) {
        if (cancelled || version !== requestVersion.current) return;
        console.error("历史查询失败", e);
        restoringScroll.current = false;
        pendingRestore.current = null;
        loadedCount.current = 0;
        setItems([]);
        setHasMore(false);
        setQueryError(errorText(e));
      } finally {
        if (!cancelled && version === requestVersion.current) setLoading(false);
      }
    }, search ? 150 : 0);
    return () => {
      cancelled = true;
      requestVersion.current++;
      window.clearTimeout(t);
    };
  }, [queryKey, search, category, fetchPage, rememberScroll, retryNonce, invalidateDetails]);

  /// 滚动接近底部时追加下一页
  const loadMore = useCallback(() => {
    if (restoringScroll.current || loading || fetchingMore.current || !hasMore || loadingMore) return;
    const version = requestVersion.current;
    const key = queryKey;
    fetchingMore.current = true;
    setLoadMoreError(null);
    setLoadingMore(true);
    // 用已消费的数据库偏移量继续翻页。新增历史会改变结果集位置，
    // items.length 会因跨页重复项去重而小于实际 offset，导致重复请求同一页。
    void fetchPage(loadedCount.current, true, PAGE_SIZE, undefined, version)
      .then((applied) => {
        if (applied && queryKeyRef.current === key) {
          setLoadMoreRevisionKey(key);
          setLoadMoreRevision((revision) => revision + 1);
        }
      })
      .catch((error) => {
        if (requestVersion.current === version) setLoadMoreError(errorText(error));
      })
      .finally(() => {
        if (requestVersion.current === version) {
          fetchingMore.current = false;
          setLoadingMore(false);
        }
      });
  }, [fetchPage, hasMore, loadingMore, loading, queryKey]);

  const maybeLoadMoreAtBottom = useCallback(() => {
    if (category === "chat" || restoringScroll.current || loading || loadingMore || !hasMore) return;
    const element = listRef.current;
    if (!element || element.scrollHeight - element.scrollTop - element.clientHeight >= LOAD_MORE_THRESHOLD) return;
    loadMore();
  }, [category, hasMore, listRef, loadMore, loading, loadingMore]);
  loadMoreAtBottomRef.current = maybeLoadMoreAtBottom;

  // 一页结果若被去重或高度不足以离开底部，继续拉取下一页，直到填满视口。
  useEffect(() => {
    if (loadMoreRevision <= handledLoadMoreRevision.current || loading || loadingMore) return;
    handledLoadMoreRevision.current = loadMoreRevision;
    if (loadMoreRevisionKey !== queryKey || category === "chat" || !hasMore) return;
    maybeLoadMoreAtBottom();
  }, [loadMoreRevision, loadMoreRevisionKey, loading, loadingMore, hasMore, queryKey, category, maybeLoadMoreAtBottom]);

  /// 滚动处理:回到顶部按钮的出现/消失 + 追加加载
  const onScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const el = e.currentTarget;
      if (category === "chat" || restoringScroll.current) return;
      const st = el.scrollTop;
      const goingUp = st < lastScrollTop.current;

      // 规则:已下滚超过阈值 && 正在向上滚 → 显示;一旦向下滚或回到阈值上方 → 隐藏
      if (st > BACK_TOP_THRESHOLD && goingUp) setShowBackTop(true);
      else if (!goingUp || st <= BACK_TOP_THRESHOLD) setShowBackTop(false);

      // 接近底部 → 追加
      maybeLoadMoreAtBottom();
      if (rememberScroll) {
        const topOnly = { top: st, count: loadedCount.current };
        scrollMemo.current[queryKey] = topOnly;
        viewRef.current.scroll = topOnly;
        if (scrollBookmarkTimer.current != null) window.clearTimeout(scrollBookmarkTimer.current);
        scrollBookmarkTimer.current = window.setTimeout(() => {
          scrollBookmarkTimer.current = null;
          if (queryKeyRef.current !== queryKey) return;
          const bookmark = captureBookmark(listRef.current, loadedCount.current);
          scrollMemo.current[queryKey] = bookmark;
          viewRef.current.scroll = bookmark;
        }, 120);
      }
      lastScrollTop.current = st;
    },
    [maybeLoadMoreAtBottom, rememberScroll, category, queryKey],
  );

  const scrollToTop = useCallback(() => {
    listRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  const copy = useCallback(async (item: HistoryItem) => {
    try {
      await copyItem(item.id);
    } catch (e) {
      void message.error({ key: "clipboard-write", content: `复制失败，${String(e)}` });
    }
  }, []);

  // 双击/Enter:粘贴回注到呼出前的目标应用(核心交互)
  const paste = useCallback(async (item: HistoryItem, plainText = false) => {
    try {
      await pasteItem(item.id, plainText);
    } catch (e) {
      void message.error({ key: "clipboard-write", content: `粘贴失败，${String(e)}` });
    }
  }, []);

  // ↑↓ 移动选中，Enter 粘贴；输入框、弹层和任意按钮自行处理 Enter。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      const overlayOpen = !!target?.closest(".ant-modal,.ant-dropdown,.ant-image-preview,[role=dialog]")
        || !!document.querySelector(
          ".ant-image-preview-wrap:not([aria-hidden=true]),"
          + ".ant-dropdown:not(.ant-dropdown-hidden),"
          + ".ant-modal-root .ant-modal-wrap:not([style*='display: none'])",
        );
      if (overlayOpen) return;

      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }

      if (e.key === "Escape" && search) {
        e.preventDefault();
        e.stopImmediatePropagation();
        saveCurrentScrollBookmark();
        setSearch("");
        return;
      }

      if (category === "chat" || e.isComposing) return;
      if (target?.closest("input,textarea,select,[contenteditable=true]")) return;

      if (!e.repeat && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
        const digitMatch = /^Digit([1-9])$/.exec(e.code) ?? /^([1-9])$/.exec(e.key);
        const index = digitMatch ? Number(digitMatch[1]) - 1 : -1;
        const item = index >= 0 ? items[index] : undefined;
        if (item) {
          e.preventDefault();
          e.stopPropagation();
          setSelectedId(item.id);
          void paste(item);
          return;
        }
      }

      if (!e.repeat && (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey
        && (e.code === "KeyV" || e.key.toLowerCase() === "v")) {
        const item = items.find((entry) => entry.id === (selectedId ?? items[0]?.id));
        if (item) {
          e.preventDefault();
          e.stopPropagation();
          setSelectedId(item.id);
          void paste(item, true);
          return;
        }
      }

      const actionFocused = target instanceof HTMLButtonElement && target.matches(".entry-quick-action");
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (actionFocused && target instanceof HTMLButtonElement) target.blur();
        e.preventDefault();
        const nextId = resolveArrowSelection(
          items.map((it) => it.id),
          selectedId,
          e.key,
        );
        if (nextId != null) {
          if (nextId === selectedId) {
            focusEntryCard(nextId);
          } else {
            pendingFocusIdRef.current = nextId;
            setSelectedId(nextId);
          }
        }
      } else {
        const isInteractiveTarget = !!target?.closest(
          "button,a,[role=button],[role=menuitem],[role=tab],[role=radio],.ant-segmented-item",
        );
        if (shouldWindowHandleEnterPaste(e, { batchMode, selectedId, isInteractiveTarget })) {
          const item = items.find((it) => it.id === selectedId);
          if (item) void paste(item);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [items, selectedId, batchMode, paste, category, search, saveCurrentScrollBookmark, focusEntryCard]);

  // 方向键切换选中后同步 DOM 焦点到目标卡片，避免 Enter 仍落回旧聚焦卡片。
  useLayoutEffect(() => {
    const pendingId = pendingFocusIdRef.current;
    if (pendingId == null || pendingId !== selectedId) return;
    if (focusEntryCard(pendingId)) {
      pendingFocusIdRef.current = null;
      return;
    }
    const frame = requestAnimationFrame(() => {
      if (pendingFocusIdRef.current === pendingId) {
        focusEntryCard(pendingId);
        pendingFocusIdRef.current = null;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedId, items, focusEntryCard]);

  const togglePin = useCallback(async () => {
    const next = !pinned;
    await setPinned(next); // 后端:窗口置顶 + 状态广播
    setPinnedState(next);
  }, [pinned]);

  // 失焦自动隐藏(置顶时保持;与旧版行为一致)
  useEffect(() => {
    return subscribeAsync(async (active) => {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        return getCurrentWindow().onFocusChanged(({ payload: focused }) => {
          if (active() && !focused && !pinnedRef.current) {
            void import("@tauri-apps/api/core").then(({ invoke }) => invoke("hide_main"));
          }
        });
    });
  }, []);

  // 后端图钉状态同步(Ctrl+Alt+T 也会切换)
  useEffect(() => {
    return subscribeEvent<boolean>("pinned-changed", (e) => setPinnedState(e.payload));
  }, []);

  // 剪贴板健康告警:被其他程序长期独占 / 捕获卡死 / 恢复
  useEffect(() => {
    const unlisten = [
          subscribeEvent<string>("clipboard-blocked", (e) => {
            void message.warning({ content: e.payload, duration: 6 });
          }),
          subscribeEvent<string>("clipboard-watchdog", (e) => {
            void message.error({ content: e.payload, duration: 8 });
          }),
          subscribeEvent("clipboard-unblocked", () => {
            void message.success({ content: "剪贴板已恢复，监听继续", duration: 3 });
          }),
    ];
    return () => unlisten.forEach((fn) => fn());
  }, []);

  // Refresh the loaded range so search, pinyin and category filtering stay authoritative.
  // 刷新当前结果时保持可视位置。rememberScroll 仅控制窗口重新打开时是否恢复。
  const refreshCurrent = useCallback(async (preserveScroll = true) => {
    if (category === "chat") return false;
    const key = queryKey;
    const version = ++requestVersion.current;
    const keep = preserveScroll ? captureBookmark(listRef.current, loadedCount.current) : undefined;
    invalidateDetails();
    invalidateTags();
    restoringScroll.current = true;
    fetchingMore.current = false;
    setLoadingMore(false);
    try {
      const applied = await fetchPage(
        0,
        false,
        Math.max(PAGE_SIZE, loadedCount.current),
        keep,
        version,
      );
      if (version !== requestVersion.current || queryKeyRef.current !== key) return false;
      if (!applied) restoringScroll.current = false;
      else setLoading(false);
      return applied;
    } catch (error) {
      if (version !== requestVersion.current || queryKeyRef.current !== key) throw error;
      restoringScroll.current = false;
      pendingRestore.current = null;
      loadedCount.current = 0;
      setItems([]);
      setHasMore(false);
      setLoading(false);
      setQueryError(errorText(error));
      throw error;
    }
  }, [category, queryKey, fetchPage, invalidateDetails, invalidateTags]);

  useEffect(() => {
    return subscribeEvent("clipboard-changed", () => {
      void refreshCurrent().catch(console.error);
    });
  }, [refreshCurrent]);

  // 窗口重新呼出时整体重查:补齐弹窗隐藏期间捕获的内容
  useEffect(() => {
    return subscribeEvent("history-refresh", () => {
      void refreshCurrent().catch(console.error);
    });
  }, [refreshCurrent]);

  const itemById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const selectedBulkItems = useMemo(
    () => {
      const selected: HistoryItem[] = [];
      for (const id of bulkSelectedIds) {
        const item = itemById.get(id);
        if (item) selected.push(item);
      }
      return selected;
    },
    [bulkSelectedIds, itemById],
  );
  const selectedAllText = selectedBulkItems.length > 0
    && selectedBulkItems.every((item) => item.entryType === "Text");
  const allLoadedSelected = items.length > 0 && items.every((item) => bulkSelectedIds.has(item.id));

  useEffect(() => {
    setBulkSelectedIds(new Set());
  }, [queryKey]);

  useEffect(() => {
    if (category === "chat") {
      setBatchMode(false);
      setBulkSelectedIds(new Set());
    }
  }, [category]);

  useEffect(() => {
    setBulkSelectedIds((current) => {
      const available = new Set(items.map((item) => item.id));
      const next = new Set([...current].filter((id) => available.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [items]);

  useEffect(() => {
    if (!undoDelete) return;
    const timer = window.setTimeout(() => setUndoDelete(null), 10_000);
    return () => window.clearTimeout(timer);
  }, [undoDelete]);

  const toggleStar = useCallback(async (item: HistoryItem) => {
    const starred = !item.starred;
    setItems((prev) => category === "starred" && !starred
      ? prev.filter((entry) => entry.id !== item.id)
      : prev.map((entry) => entry.id === item.id ? { ...entry, starred } : entry));
    if (category === "starred" && !starred) {
      setSelectedId((current) => current === item.id ? null : current);
      setBulkSelectedIds((current) => {
        if (!current.has(item.id)) return current;
        const next = new Set(current);
        next.delete(item.id);
        return next;
      });
    }
    try {
      await historyToggleStar(item.id, starred);
    } catch (error) {
      void message.error(`更新收藏失败，${String(error)}`);
      void refreshCurrent(true).catch(console.error);
    }
  }, [category, refreshCurrent]);

  const toggleBulkSelection = useCallback((id: number) => {
    setBulkSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(() => {
    setBulkSelectedIds(allLoadedSelected ? new Set() : new Set(items.map((item) => item.id)));
  }, [allLoadedSelected, items]);

  const deleteItems = useCallback(async (ids: number[]) => {
    const unique = [...new Set(ids)].filter((id) => items.some((item) => item.id === id));
    if (unique.length === 0) return;
    setBatchBusy("delete");
    try {
      const token = await historyDeleteBatch(unique);
      const deleted = new Set(unique);
      setItems((current) => current.filter((item) => !deleted.has(item.id)));
      loadedCount.current = Math.max(0, loadedCount.current - unique.length);
      setBulkSelectedIds((current) => {
        const next = new Set([...current].filter((id) => !deleted.has(id)));
        return next;
      });
      setSelectedId((current) => current != null && deleted.has(current) ? null : current);
      unique.forEach((id) => {
        detailCache.current.delete(id);
        detailRequests.current.delete(id);
      });
      setUndoDelete({ token, ids: unique });
    } catch (error) {
      void message.error(`删除失败，${errorText(error)}`);
    } finally {
      setBatchBusy(null);
    }
  }, [items]);

  const undoLastDelete = useCallback(async () => {
    if (!undoDelete || undoBusy) return;
    setUndoBusy(true);
    try {
      await historyUndoDelete(undoDelete.token);
      setUndoDelete(null);
      void refreshCurrent(true).catch(console.error);
    } catch (error) {
      void message.error(`撤销删除失败，${errorText(error)}`);
    } finally {
      setUndoBusy(false);
    }
  }, [undoDelete, undoBusy, refreshCurrent]);

  const resolveFullItem = useCallback((item: HistoryItem) => {
    return item.textTruncated ? loadDetail(item.id) : Promise.resolve(item);
  }, [loadDetail]);

  const mergeSelectedText = useCallback(async () => {
    if (!selectedAllText || selectedBulkItems.length < 2 || batchBusy) return;
    setBatchBusy("merge");
    try {
      const rows = await Promise.all(selectedBulkItems.map(resolveFullItem));
      const merged = rows.map((row) => row.text ?? "").join("\n\n");
      await smartExec({ kind: "copy_text", arg: merged });
      void message.success(`已合并复制 ${rows.length} 条文本`);
    } catch (error) {
      void message.error(`合并复制失败，${errorText(error)}`);
    } finally {
      setBatchBusy(null);
    }
  }, [selectedAllText, selectedBulkItems, batchBusy, resolveFullItem]);

  const compareSelectedText = useCallback(async () => {
    if (!selectedAllText || selectedBulkItems.length !== 2 || batchBusy) return;
    setBatchBusy("compare");
    try {
      const rows = await Promise.all(selectedBulkItems.map(resolveFullItem));
      setCompareTexts([rows[0].text ?? "", rows[1].text ?? ""]);
    } catch (error) {
      void message.error(`加载比较文本失败，${errorText(error)}`);
    } finally {
      setBatchBusy(null);
    }
  }, [selectedAllText, selectedBulkItems, batchBusy, resolveFullItem]);

  const openTagEditor = useCallback((item: HistoryItem) => {
    const epoch = tagEpoch.current;
    void historyKnownTags().then((tags) => {
      if (epoch === tagEpoch.current) setKnownTags(tags);
    }).catch(console.error);
    const cached = entryTagsRef.current[item.id];
    setTagEditor({
      item,
      tags: cached ?? [],
      loading: cached == null,
      saving: false,
      error: null,
    });
    void loadEntryTags(item.id, true).then((tags) => {
      setTagEditor((current) => current?.item.id === item.id
        ? { ...current, tags, loading: false, error: null }
        : current);
    }).catch((error) => {
      setTagEditor((current) => current?.item.id === item.id
        ? { ...current, loading: false, error: errorText(error) }
        : current);
    });
  }, [loadEntryTags]);

  const saveTagEditor = useCallback(async () => {
    if (!tagEditor || tagEditor.saving) return;
    const tags = normalizeTagList(tagEditor.tags);
    setTagEditor((current) => current ? { ...current, saving: true, error: null } : current);
    try {
      await historySetTags(tagEditor.item.id, tags);
      entryTagsRef.current = { ...entryTagsRef.current, [tagEditor.item.id]: tags };
      setEntryTagsById((current) => ({ ...current, [tagEditor.item.id]: tags }));
      setTagEditor(null);
    } catch (error) {
      setTagEditor((current) => current
        ? { ...current, saving: false, error: `保存标签失败：${errorText(error)}` }
        : current);
    }
  }, [tagEditor]);

  const runOcr = useCallback(async (item: HistoryItem, engineOverride?: string) => {
    const request = ++ocrRequest.current;
    setOcrCopying(false);
    setOcrState((prev) => ({
      item,
      loading: true,
      text: "",
      lines: [],
      error: null,
      plain: engineOverride ? prev?.plain : false,
      contrast: engineOverride ? prev?.contrast : false,
    }));
    try {
      const result = await historyOcr(item.id, engineOverride);
      if (request !== ocrRequest.current) return;
      setOcrState((prev) => ({
        item,
        loading: false,
        ...result,
        error: null,
        plain: engineOverride ? prev?.plain : false,
        contrast: engineOverride ? prev?.contrast : false,
      }));
    } catch (error) {
      if (request !== ocrRequest.current) return;
      setOcrState((prev) => ({
        item,
        loading: false,
        text: "",
        lines: [],
        error: errorText(error),
        plain: engineOverride ? prev?.plain : false,
        contrast: engineOverride ? prev?.contrast : false,
      }));
    }
  }, []);

  const closeOcr = useCallback(() => {
    ocrRequest.current += 1;
    setOcrCopying(false);
    setOcrState(null);
  }, []);

  const copyOcrText = useCallback(async (selected?: string) => {
    const payload = selected?.trim() ? selected : ocrState?.text;
    if (!payload || ocrCopying) return;
    setOcrCopying(true);
    try {
      await smartExec({ kind: "copy_text", arg: payload });
      void message.success(selected?.trim() ? "已复制选中文字" : "已复制 OCR 文本");
    } catch (error) {
      void message.error(`复制 OCR 文本失败，${errorText(error)}`);
    } finally {
      setOcrCopying(false);
    }
  }, [ocrState, ocrCopying]);

  const dragOut = useCallback(async (item: HistoryItem) => {
    try {
      await historyDragOut(item.id);
    } catch (error) {
      void message.error(`拖出失败，${errorText(error)}`);
    }
  }, []);

  // 键盘无法在无鼠标按下时发起 Win32 OLE 拖放，改为复制到剪贴板供目标应用粘贴。
  const copyForDragFallback = useCallback(async (item: HistoryItem) => {
    try {
      await copyItem(item.id);
      void message.success({
        key: "clipboard-drag-fallback",
        content: "已复制到剪贴板，可切换目标应用粘贴",
      });
    } catch (error) {
      void message.error({ key: "clipboard-write", content: `复制失败，${String(error)}` });
    }
  }, []);


  const openSettings = useCallback(async () => {
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("open_settings");
    } catch (e) {
      console.error("打开设置失败", e);
    }
  }, []);

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh", position: "relative" }}>
      {/* 单行头部:搜索框 + 置顶/设置按钮;空白处即窗口拖拽区 */}
      <div
        data-tauri-drag-region
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "10px 12px 0",
          flexShrink: 0,
        }}
      >
        <div
          data-tauri-drag-region
          className="drag-handle"
          title="拖动窗口"
          style={{
            display: "flex",
            alignItems: "center",
            padding: "4px 2px",
            color: "var(--ant-color-text-quaternary, #bbb)",
            cursor: "grab",
            flexShrink: 0,
            userSelect: "none",
          }}
        >
          <Icon name="gripVertical" size={14} style={{ pointerEvents: "none" }} />
        </div>
        <Input
          ref={searchRef}
          placeholder="搜索文本、拼音、来源应用…"
          aria-label="搜索剪贴板历史"
          value={search}
          onChange={(e) => {
            saveCurrentScrollBookmark();
            setSearch(e.target.value);
          }}
          allowClear
          style={{ flex: 1 }}
        />
        <ToolbarButton
          title={pinned ? "取消置顶" : "窗口置顶"}
          onClick={togglePin}
          active={pinned}
        >
          {pinned ? <Icon name="pinOff" size={15} /> : <Icon name="pin" size={15} />}
        </ToolbarButton>
        <ToolbarButton title="设置" onClick={openSettings}>
          <Icon name="settings" size={15} />
        </ToolbarButton>
      </div>

      {/* 分类:窄宽度自动收缩为纯图标(悬停显示文字) */}
      <div className="history-category-bar">
        <div ref={segRef} className="history-category-tabs">
        <Segmented
          block
          size="small"
          className={`cat-seg${segWidth > 0 && segWidth < SEG_ICON_MODE_WIDTH ? " cat-seg-icons" : ""}`}
          options={CATEGORIES.map((c) =>
            segWidth > 0 && segWidth < SEG_ICON_MODE_WIDTH
              ? {
                  value: c.key,
                  label: (
                    <Tooltip title={c.label} mouseEnterDelay={0.3}>
                      <span style={{ display: "inline-flex" }}>
                        {CATEGORY_ICONS[c.key]}
                      </span>
                    </Tooltip>
                  ),
                }
              : { value: c.key, label: c.label },
          )}
          value={category}
          onChange={(v) => {
            saveCurrentScrollBookmark();
            restoringScroll.current = true;
            setCategory(v as CategoryKey);
          }}
        />
        </div>
        <div className="history-category-actions">
          {category !== "chat" && (
            <button
              type="button"
              aria-label="批量"
              title={batchMode ? "退出批量选择" : "批量选择"}
              aria-pressed={batchMode}
              onClick={() => {
                setBatchMode((active) => !active);
                setBulkSelectedIds(new Set());
              }}
              className="history-action-button"
              data-active={batchMode}
            >
              <Icon name={batchMode ? "x" : "clipboardList"} size={15} />
            </button>
          )}
        </div>
      </div>

      {category !== "chat" && batchMode && (
        <div className="history-batch-bar" role="group" aria-label="批量操作">
          <Checkbox
            aria-label={allLoadedSelected ? "取消全选" : "选择已加载"}
            title={`仅选择当前已加载的 ${items.length} 条`}
            checked={allLoadedSelected}
            indeterminate={bulkSelectedIds.size > 0 && !allLoadedSelected}
            disabled={!items.length || batchBusy != null}
            onChange={toggleSelectAll}
          >全选</Checkbox>
          <span className="history-batch-status" role="status">
            {bulkSelectedIds.size ? `已选 ${bulkSelectedIds.size} 项` : "勾选要操作的条目"}
          </span>
          {bulkSelectedIds.size > 0 && (
            <div className="history-batch-actions">
              <button type="button" disabled={!selectedAllText || selectedBulkItems.length < 2 || batchBusy != null}
                title="按勾选顺序合并复制两项以上文本" onClick={() => void mergeSelectedText()}>
                {batchBusy === "merge" ? "合并中…" : "合并复制"}
              </button>
              <button type="button" disabled={!selectedAllText || selectedBulkItems.length !== 2 || batchBusy != null}
                title="选中两项文本后比较" onClick={() => void compareSelectedText()}>
                {batchBusy === "compare" ? "比较中…" : "比较"}
              </button>
              <button type="button" className="history-batch-delete" aria-label="批量删除" title="删除选中条目"
                disabled={batchBusy != null} onClick={() => void deleteItems([...bulkSelectedIds])}>
                <Icon name={batchBusy === "delete" ? "spinner" : "trash"} size={15} />
              </button>
            </div>
          )}
        </div>
      )}

      {/* 列表:分页加载 + 滚动方向感知的回到顶部按钮 */}
      <div
        ref={listRef}
        onScroll={onScroll}
        // 互传页外层不滚动,去掉 scroll-area(它会用 scrollbar-gutter 两侧预留宽度,
        // 导致互传内容与右侧滚动条被整体往里挤;滚动交给 TransferChat 自己的列表)
        className={category === "chat" ? undefined : "scroll-area"}
        style={{
          flex: 1,
          // 互传页自带内部滚动,外层不能再滚,否则顶部工具栏会跟着消息一起滚走
          overflow: category === "chat" ? "hidden" : "auto",
          // 互传页取消左右内边距,让右侧滚动条紧贴窗口边缘
          padding: category === "chat" ? "2px 0 0" : "0 4px 12px",
          minHeight: 0,
        }}
      >
        {category === "chat" ? (
          <TransferChat />
        ) : loading ? (
          // 首屏骨架:6 张占位卡片
          Array.from({ length: 6 }, (_, i) => (
            <div
              key={i}
              className="entry-card"
              style={{ height: 64, marginBottom: 6, opacity: 0.5 }}
            >
              <div
                style={{
                  height: 10,
                  width: "40%",
                  borderRadius: 4,
                  background: "rgba(128,128,128,0.25)",
                  marginBottom: 10,
                }}
              />
              <div
                style={{
                  height: 14,
                  width: "80%",
                  borderRadius: 4,
                  background: "rgba(128,128,128,0.18)",
                }}
              />
            </div>
          ))
        ) : queryError != null ? (
          <div className="entry-error" role="alert">
            <Icon name="info" size={22} />
            <div className="entry-error-title">{search ? "搜索失败" : "历史加载失败"}</div>
            <div className="entry-error-detail">{queryError}</div>
            <button
              type="button"
              className="entry-error-retry"
              onClick={() => setRetryNonce((value) => value + 1)}
            >
              <Icon name="refresh" size={13} />
              重试
            </button>
          </div>
        ) : items.length === 0 ? (
          <Empty
            style={{ paddingTop: 80 }}
            description="暂无剪贴板内容"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        ) : (
          /* PreviewGroup 通过 React context 覆盖当前挂载的图片条目，保留缩放和切图。 */
          <AntImage.PreviewGroup preview={{ imageRender: renderHistoryPreview }}>
            <HistoryVirtualList
              ref={virtualRef}
              items={items}
              selectedId={selectedId}
              listRef={listRef}
              onContentChange={maybeLoadMoreAtBottom}
              renderItem={(item, index) => (
                <EntryCard
                  index={index}
                  item={item}
                  selected={batchMode ? bulkSelectedIds.has(item.id) : selectedId === item.id}
                  batchMode={batchMode}
                  checked={bulkSelectedIds.has(item.id)}
                  onToggleCheck={() => toggleBulkSelection(item.id)}
                  onSelect={() => setSelectedId(item.id)}
                  onCopy={() => void copy(item)}
                  onPaste={(plainText = false) => void paste(item, plainText)}
                  onUpdated={() => { void refreshCurrent(true).catch(console.error); }}
                  quickActions={quickActions}
                  loadDetail={loadDetail}
                  detailRevision={detailRevision}
                  tags={entryTagsById[item.id] ?? []}
                  tagRevision={tagRevision}
                  loadEntryTags={loadEntryTags}
                  onEditTags={() => openTagEditor(item)}
                  onOcr={() => void runOcr(item)}
                  onDragOut={() => void dragOut(item)}
                  onKeyboardDragOut={() => void copyForDragFallback(item)}
                  onToggleStar={() => void toggleStar(item)}
                  onDelete={() => void deleteItems([item.id])}
                />
              )}
              footer={(
                <>
                  {loadingMore && (
                    <div style={{ textAlign: "center", padding: "10px 0" }}>
                      <Spin size="small" />
                    </div>
                  )}
                  {loadMoreError && !loadingMore && (
                    <div style={{ textAlign: "center", padding: "8px 0" }}>
                      <button
                        type="button"
                        className="entry-error-retry"
                        title={loadMoreError}
                        onClick={loadMore}
                      >
                        <Icon name="refresh" size={13} />
                        加载失败，点击重试
                      </button>
                    </div>
                  )}
                  {!hasMore && items.length > PAGE_SIZE / 2 && (
                    <div
                      style={{
                        textAlign: "center",
                        padding: "8px 0 2px",
                        fontSize: 11,
                        color: "var(--ant-color-text-quaternary, #bbb)",
                      }}
                    >
                      已加载全部 {items.length} 条
                    </div>
                  )}
                </>
              )}
            />
          </AntImage.PreviewGroup>
        )}
      </div>

      {/* 回到顶部:仅"下滚后向上滚"时淡入,再向下滚即淡出 */}
      <button
        className={`back-top ${showBackTop ? "show" : ""}`}
        onClick={scrollToTop}
        tabIndex={showBackTop ? 0 : -1}
        aria-hidden={!showBackTop}
      >
        <Icon name="arrowUp" size={16} />
      </button>

      {undoDelete && (
        <div
          className="entry-undo-toast"
          role="status"
          style={{
            position: "absolute",
            left: "50%",
            bottom: 16,
            transform: "translateX(-50%)",
            zIndex: 20,
            display: "flex",
            alignItems: "center",
            gap: 8,
            maxWidth: "calc(100% - 32px)",
            padding: "7px 10px",
            border: "1px solid var(--ant-color-border-secondary, rgba(128,128,128,0.2))",
            borderRadius: 10,
            background: "var(--ant-color-bg-elevated, #fff)",
            boxShadow: "0 6px 20px rgba(0,0,0,0.18)",
            color: "var(--ant-color-text, #333)",
            fontSize: 12,
          }}
        >
          <span>已删除 {undoDelete.ids.length} 条</span>
          <button
            type="button"
            disabled={undoBusy}
            onClick={() => void undoLastDelete()}
            style={{
              height: 24,
              padding: "0 8px",
              border: 0,
              borderRadius: 6,
              color: "var(--ant-color-primary, #2563eb)",
              background: "var(--ant-color-primary-bg, rgba(37,99,235,0.08))",
              cursor: undoBusy ? "default" : "pointer",
            }}
          >
            {undoBusy ? "撤销中…" : "撤销"}
          </button>
          <button
            type="button"
            aria-label="关闭撤销提示"
            onClick={() => setUndoDelete(null)}
            style={{
              display: "inline-flex",
              width: 22,
              height: 22,
              alignItems: "center",
              justifyContent: "center",
              padding: 0,
              border: 0,
              borderRadius: 5,
              color: "var(--ant-color-text-tertiary, #999)",
              background: "transparent",
              cursor: "pointer",
            }}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      )}

      <Modal
        title="编辑收藏标签"
        open={tagEditor != null}
        okText="保存"
        cancelText="取消"
        confirmLoading={tagEditor?.saving ?? false}
        okButtonProps={{ disabled: tagEditor?.loading ?? false }}
        onOk={() => void saveTagEditor()}
        onCancel={() => setTagEditor(null)}
        width={420}
      >
        {tagEditor && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {tagEditor.loading ? (
              <div style={{ display: "flex", justifyContent: "center", padding: "18px 0" }}>
                <Spin size="small" />
              </div>
            ) : (
              <Select
                mode="tags"
                aria-label="收藏标签"
                value={tagEditor.tags}
                placeholder="输入标签后回车，可用逗号分隔"
                tokenSeparators={[",", "，"]}
                options={normalizeTagList([...knownTags, ...tagEditor.tags])
                  .map((tag) => ({ label: tag, value: tag }))}
                onChange={(tags) => setTagEditor((current) => current
                  ? { ...current, tags: normalizeTagList(tags), error: null }
                  : current)}
                style={{ width: "100%" }}
              />
            )}
            {tagEditor.error && (
              <div role="alert" style={{ color: "var(--ant-color-error-text, #cf1322)", fontSize: 12 }}>
                {tagEditor.error}
              </div>
            )}
          </div>
        )}
      </Modal>

      <Modal
        open={ocrState != null}
        onCancel={closeOcr}
        title={null}
        footer={null}
        closable={false}
        width={660}
        centered
        modalRender={(node) => (
          <div role="presentation" style={{ pointerEvents: "auto" }}>{node}</div>
        )}
        styles={{
          content: { padding: 0, overflow: "hidden", borderRadius: 14 },
          body: { padding: 0 },
        }}
      >
        {ocrState && (() => {
          const hasPositioned = Boolean(ocrState.imagePath && ocrState.lines.length > 0);
          const lineCount = ocrState.text.trim()
            ? ocrState.text.split(/\r?\n/).filter((line) => line.trim()).length
            : 0;
          const charCount = Array.from(ocrState.text.replace(/\s+/g, "")).length;
          return (
            <div className="ocr-modal-shell" role="dialog" aria-label="OCR 识别结果">
              <div className="ocr-modal-header">
                <div className="ocr-modal-title-group">
                  <Icon name="ocr" size={16} color="var(--ant-color-primary, #2563eb)" />
                  <span className="ocr-modal-title">OCR 识别结果</span>
                  {!ocrState.loading && !ocrState.error && charCount > 0 && (
                    <span className="ocr-modal-meta">{lineCount} 行 · {charCount} 字</span>
                  )}
                </div>
                <div className="ocr-modal-controls">
                  <OcrEngineSwitcher
                    tone="surface"
                    disabled={ocrState.loading}
                    onSelectEngine={(engineId) => void runOcr(ocrState.item, engineId)}
                  />
                  {hasPositioned && !ocrState.loading && !ocrState.error && (
                    <div className="ocr-modal-segment" role="group" aria-label="识别视图">
                      <button
                        type="button"
                        aria-pressed={!ocrState.plain && !ocrState.contrast}
                        onClick={() => setOcrState({ ...ocrState, plain: false, contrast: false })}
                      >
                        原图定位
                      </button>
                      <button
                        type="button"
                        aria-pressed={!ocrState.plain && Boolean(ocrState.contrast)}
                        onClick={() => setOcrState({ ...ocrState, plain: false, contrast: true })}
                      >
                        校对
                      </button>
                      <button
                        type="button"
                        aria-pressed={Boolean(ocrState.plain)}
                        onClick={() => setOcrState({ ...ocrState, plain: true })}
                      >
                        纯文本
                      </button>
                    </div>
                  )}
                  <button type="button" className="ocr-modal-close" aria-label="关闭" onClick={closeOcr}>
                    <Icon name="x" size={15} />
                  </button>
                </div>
              </div>

              <div className="ocr-modal-body">
                {ocrState.loading ? (
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10, padding: "56px 0" }}>
                    <Spin size="small" />
                    <span style={{ fontSize: 13, color: "var(--ant-color-text-secondary)" }}>正在识别图片文字…</span>
                  </div>
                ) : ocrState.error ? (
                  <div role="alert" style={{ padding: "36px 24px", color: "var(--ant-color-error-text, #cf1322)", fontSize: 13 }}>
                    OCR 识别失败：{ocrState.error}
                  </div>
                ) : hasPositioned && !ocrState.plain ? (
                  <OcrImage
                    key={ocrState.item.id}
                    src={imageSrc(ocrState.imagePath!)}
                    lines={ocrState.lines}
                    contrast={ocrState.contrast}
                    onError={() => setOcrState(current => current === ocrState ? { ...current, imagePath: undefined } : current)}
                  />
                ) : (
                  <div className="entry-ocr-result ocr-modal-plain">
                    {ocrState.text.trim() ? ocrState.text : "未识别到文字"}
                  </div>
                )}
              </div>

              <div className="ocr-modal-footer">
                <span className="ocr-modal-hint">
                  {ocrState.loading
                    ? "识别完成后可直接拖选文字"
                    : ocrState.error
                      ? "请重试或切换 OCR 引擎"
                      : hasPositioned && !ocrState.plain
                        ? "直接在图上拖选文字，按 Ctrl+C 复制选中内容"
                        : "支持直接选中部分内容或一键复制全文"}
                </span>
                <div className="ocr-modal-actions">
                  {ocrState.error && (
                    <Button size="small" onClick={() => void runOcr(ocrState.item)}>重试</Button>
                  )}
                  <Button
                    size="small"
                    type="primary"
                    disabled={ocrState.loading || !ocrState.text.trim()}
                    loading={ocrCopying}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void copyOcrText(window.getSelection()?.toString())}
                  >
                    复制文本
                  </Button>
                </div>
              </div>
            </div>
          );
        })()}
      </Modal>

      {compareTexts && (
        <HistoryComparison
          texts={compareTexts}
          onClose={() => setCompareTexts(null)}
        />
      )}
    </div>
  );
}

function ToolbarButton({
  title, onClick, children, active = false,
}: {
  title: string;
  onClick: () => void;
  children: ReactNode;
  /// 激活态(如已置顶):品牌色填充 + 反色图标
  active?: boolean;
}) {
  const baseBg = active ? "var(--ant-color-primary, #2563EB)" : "transparent";
  const baseColor = active
    ? "var(--ant-color-white, #fff)"
    : "var(--ant-color-text-secondary, #666)";
  return (
    <Tooltip title={title} mouseEnterDelay={0.3}>
      <button
        onClick={onClick}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: 28,
          height: 28,
          border: "none",
          borderRadius: 6,
          background: baseBg,
          color: baseColor,
          cursor: "pointer",
          flexShrink: 0,
          transition: "background 0.15s, color 0.15s",
        }}
        onMouseEnter={(e) =>
          (e.currentTarget.style.background = active
            ? "var(--ant-color-primary-hover, #1d4ed8)"
            : "rgba(128,128,128,0.15)")
        }
        onMouseLeave={(e) => (e.currentTarget.style.background = baseBg)}
      >
        {children}
      </button>
    </Tooltip>
  );
}

function EntryCard({
  index, item, selected, batchMode, checked, onToggleCheck, onSelect, onCopy, onPaste,
  onToggleStar, onDelete, onUpdated, quickActions, loadDetail, detailRevision, tags,
  tagRevision, loadEntryTags, onEditTags, onOcr, onDragOut, onKeyboardDragOut,
}: {
  index: number;
  item: HistoryItem;
  selected: boolean;
  batchMode: boolean;
  checked: boolean;
  onToggleCheck: () => void;
  onSelect: () => void;
  onCopy: () => void;
  onPaste: (plainText?: boolean) => void;
  onToggleStar: () => void;
  onDelete: () => void;
  onUpdated: () => void;
  quickActions: QuickActionId[];
  loadDetail: (id: number) => Promise<HistoryItem>;
  detailRevision: number;
  tags: string[];
  tagRevision: number;
  loadEntryTags: (id: number) => Promise<string[]>;
  onEditTags: () => void;
  onOcr: () => void;
  onDragOut: () => void;
  onKeyboardDragOut: () => void;
}) {
  const [hover, setHover] = useState(false);
  const [smart, setSmart] = useState<SmartAction | null>(null);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(item.text ?? "");
  const [remarking, setRemarking] = useState(false);
  const [remarkText, setRemarkText] = useState(item.remark ?? "");
  const [savingRemark, setSavingRemark] = useState(false);
  const [detail, setDetail] = useState<HistoryItem | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState(false);
  useEffect(() => {
    setDetail(null);
    setDetailError(false);
    setDetailLoading(false);
  }, [item.id, item.text, item.textTruncated, detailRevision]);
  useEffect(() => {
    if (!hover || !item.textTruncated) {
      if (!hover) setDetailLoading(false);
      return;
    }
    if (detail) return;
    let active = true;
    setDetailLoading(true);
    setDetailError(false);
    void loadDetail(item.id)
      .then((row) => { if (active) setDetail(row); })
      .catch((error) => {
        console.error("读取完整文本失败", error);
        if (active) setDetailError(true);
      })
      .finally(() => { if (active) setDetailLoading(false); });
    return () => { active = false; };
  }, [hover, item.id, item.textTruncated, detail, loadDetail]);
  useEffect(() => {
    if (!item.starred) return;
    void loadEntryTags(item.id).catch((error) => console.error("读取收藏标签失败", error));
  }, [item.id, item.starred, loadEntryTags, tagRevision]);

  const fullRow = useCallback(() => {
    if (!item.textTruncated) return Promise.resolve(item);
    if (detail) return Promise.resolve(detail);
    return loadDetail(item.id);
  }, [detail, item, loadDetail]);

  // 菜单打开时检测智能动作(完整元数据,不受开关门控)
  const detectSmart = useCallback(() => {
    if (item.entryType !== "Text") {
      setSmart(null);
      return;
    }
    void fullRow()
      .then((row) => smartDetect(row.text ?? "", false))
      .then(setSmart)
      .catch(() => setSmart(null));
  }, [item.entryType, fullRow]);

  const runSmart = useCallback(async (spec: SmartAction["primary"]) => {
    try {
      await smartExec(spec);
    } catch (e) {
      console.error("智能操作失败", e);
      void message.error(`${spec.kind === "open_url" ? "打开链接" : "智能操作"}失败: ${String(e)}`);
    }
  }, []);

  // 仅远端条目回落到设备名，避免把本机名误读为同步来源。
  const sourceName = item.sourceAppName ?? (item.origin === 1 ? (item.deviceName ?? "远端设备") : "本机");
  const availableQuickActions = quickActions.filter(
    (id) => item.entryType === "Text" || (id !== "edit" && id !== "remark"),
  );
  const showQuickActions = !batchMode && (selected || hover);
  const hasImage = item.entryType === "Image" && !!(item.imagePath || item.imageRef);
  const canDragOut = item.entryType === "File" ? item.files.length > 0 : hasImage;

  function runAction(key: string) {
    switch (key) {
      case "copy": onCopy(); break;
      case "paste": onPaste(); break;
      case "paste-plain": onPaste(true); break;
      case "pin":
        void pinHistoryItem(item.id).catch((error) => {
          console.error("条目贴图失败", error);
          void message.error("贴图失败，" + String(error));
        });
        break;
      case "star": onToggleStar(); break;
      case "delete": onDelete(); break;
      case "remark":
        setRemarkText(item.remark ?? "");
        setRemarking(true);
        break;
      case "edit":
        void fullRow().then((row) => {
          setEditText(row.text ?? "");
          setEditing(true);
        }).catch((error) => message.error(`读取文本失败，${String(error)}`));
        break;
      case "tags": onEditTags(); break;
      case "ocr": onOcr(); break;
      case "reveal-image":
        void historyImagePath(item.id).then(arg => smartExec({ kind: "locate_path", arg }))
          .catch(error => message.error(`打开失败，${String(error)}`));
        break;
      case "reveal-file":
        void smartExec({ kind: "open_path", arg: item.files[0]?.path ?? "" });
        break;
      case "smart-primary":
        if (smart) void runSmart(smart.primary);
        break;
      case "smart-secondary":
        if (smart?.secondary) void runSmart(smart.secondary);
        break;
    }
  }

  const menu: MenuProps = {
    items: [
      { key: "copy", icon: <Icon name="copy" size={13} />, label: "复制" },
      { key: "paste", icon: <Icon name="clipboardPaste" size={13} />, label: "粘贴到目标" },
      ...(item.entryType === "Text" || item.entryType === "Image"
        ? [{ key: "pin", icon: <Icon name="pin" size={13} />, label: "贴图" }]
        : []),
      ...(item.entryType === "Text"
        ? [{ key: "paste-plain", icon: <Icon name="type" size={13} />, label: "纯文本粘贴" }]
        : []),
      // 智能动作(按内容动态注入)
      ...(smart
        ? ([
            { type: "divider" },
            {
              key: "smart-primary",
              icon: <Icon name={smart.primary.kind === "locate_path" || smart.primary.kind === "open_path" ? "folderOpen" : "externalLink"} size={13} />,
              label: smartActionLabel(smart.primary, smart.title),
            },
            ...(smart.secondary
              ? [{
                  key: "smart-secondary",
                  icon: smart.secondary.kind === "open_file"
                    ? <FileTypeIcon fileName={smart.secondary.arg} size={15} />
                    : <Icon name="copy" size={13} />,
                  label: smartActionLabel(smart.secondary, smart.title, true),
                }]
              : []),
          ] as NonNullable<MenuProps["items"]>)
        : []),
      ...(item.entryType === "Image"
        ? ([
            { type: "divider" },
            ...(hasImage
              ? [{ key: "reveal-image", icon: <Icon name="folderOpen" size={13} />, label: "打开所在位置" }]
              : []),
            {
              key: "ocr",
              icon: <Icon name="type" size={13} />,
              label: "提取文本",
              disabled: !hasImage,
            },
          ] as NonNullable<MenuProps["items"]>)
        : []),
      ...(item.entryType === "File" && item.files.length > 0
        ? ([
            { type: "divider" },
            { key: "reveal-file", icon: <Icon name="folderOpen" size={13} />, label: "打开所在位置" },
          ] as NonNullable<MenuProps["items"]>)
        : []),
      { type: "divider" },
      {
        key: "star",
        icon: <Icon name="star" size={13} fill={item.starred ? "#f59e0b" : "none"} color={item.starred ? "#f59e0b" : "currentColor"} />,
        label: item.starred ? "取消收藏" : "收藏",
      },
      ...(item.starred
        ? ([
            { key: "tags", icon: <Icon name="stickyNote" size={13} />, label: "编辑标签…" },
          ] as NonNullable<MenuProps["items"]>)
        : []),
      ...(item.entryType === "Text"
        ? ([
            { key: "edit", icon: <Icon name="penLine" size={13} />, label: "编辑文本…" },
            { key: "remark", icon: <Icon name="stickyNote" size={13} />, label: "备注…" },
          ] as NonNullable<MenuProps["items"]>)
        : []),
      { type: "divider" },
      { key: "delete", icon: <Icon name="trash" size={13} />, label: "删除", danger: true },
    ] as NonNullable<MenuProps["items"]>,
    onClick: ({ key, domEvent }) => {
      domEvent.stopPropagation();
      runAction(key);
    },
  };

  return (
    <>
      <Dropdown menu={menu} trigger={["contextMenu"]} onOpenChange={(o) => { if (o) detectSmart(); }}>
      <div
        className="entry-card"
        data-id={item.id}
        data-index={index}
        tabIndex={0}
        onClick={() => batchMode ? onToggleCheck() : onSelect()}
        onFocus={(event) => {
          if (event.target === event.currentTarget && !batchMode) {
            onSelect();
          }
        }}
        onKeyDown={(event) => {
          const action = resolveEntryCardKeyAction(event, {
            batchMode,
            isSelfTarget: event.target === event.currentTarget,
          });
          if (action === "none") return;
          event.preventDefault();
          if (action === "select") {
            onSelect();
          } else if (action === "toggle-check") {
            onToggleCheck();
          } else if (action === "select-and-paste") {
            onSelect();
            onPaste(false);
          }
        }}
        onDoubleClick={() => { if (!batchMode) onPaste(false); }}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        style={{
          padding: "8px 10px",
          borderRadius: 8,
          // 底色统一浅灰;hover/选中用边框区分,不变整卡底色
          background: "var(--entry-bg, rgba(128,128,128,0.06))",
          border: `1px solid ${
            selected
              ? "var(--ant-color-primary, #2563EB)"
              : hover
                ? "rgba(37, 99, 235, 0.45)"
                : "rgba(128,128,128,0.16)"
          }`,
          // 选中加粗为视觉 2px(inset 阴影叠加,不引起布局抖动)
          boxShadow: selected
            ? "inset 0 0 0 1px var(--ant-color-primary, #2563EB)"
            : undefined,
          cursor: "pointer",
          overflow: "hidden",
          transition: "border-color 0.12s, box-shadow 0.12s",
        }}
      >
        <div className="entry-header">
          {batchMode && (
            <span
              style={{ display: "inline-flex", alignItems: "center", flexShrink: 0 }}
              onClick={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              <Checkbox
                className="entry-batch-checkbox"
                checked={checked}
                aria-label={`选择条目 ${item.id}`}
                onChange={onToggleCheck}
              />
            </span>
          )}
          <SourceIcon item={item} />
          <span className="entry-source" title={sourceName}>{sourceName}</span>
          {item.oversized && (
            <span
              title="图片原始体积超过 10MB，仅本地保存，不参与同步"
              style={{
                padding: "0 5px",
                borderRadius: 4,
                fontSize: 10,
                lineHeight: "15px",
                color: "#b45309",
                background: "rgba(245,158,11,0.14)",
                flexShrink: 0,
              }}
            >
              仅本地 · 超 10MB
            </span>
          )}
          <div className="entry-header-right">
            {showQuickActions && canDragOut && (
              <span
                className="entry-drag-handle"
                draggable
                role="button"
                tabIndex={0}
                aria-label="拖到其他应用（按回车或空格复制）"
                title="按住拖到其他应用（键盘回车/空格复制）"
                onDragStart={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onDragOut();
                }}
                onKeyDown={(event) => {
                  const action = resolveDragHandleKeyAction(event);
                  if (action === "none") return;
                  event.preventDefault();
                  event.stopPropagation();
                  if (action === "copy-fallback") {
                    onKeyboardDragOut();
                  }
                }}
                onClick={(event) => event.stopPropagation()}
                onDoubleClick={(event) => event.stopPropagation()}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  width: 18,
                  height: 22,
                  color: "var(--ant-color-text-tertiary, #999)",
                  cursor: "grab",
                  flexShrink: 0,
                }}
              >
                <Icon name="gripVertical" size={13} />
              </span>
            )}
            {showQuickActions && availableQuickActions.length > 0 && (
              <div
                className="entry-quick-actions"
                role="group"
                aria-label="条目快捷操作"
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
              >
              {availableQuickActions.map((id) => {
                const { icon, label } = QUICK_ACTIONS[id];
                const starred = id === "star" && item.starred;
                const title = starred ? "取消收藏" : label;
                return (
                  <Tooltip key={id} title={title} mouseEnterDelay={0.3}>
                    <button
                      type="button"
                      className="entry-quick-action"
                      aria-label={title}
                      aria-pressed={id === "star" ? starred : undefined}
                      onClick={(e) => { if (e.detail <= 1) runAction(id); }}
                    >
                      <Icon name={icon} size={14} fill={starred ? "currentColor" : undefined} />
                    </button>
                  </Tooltip>
                );
              })}
              </div>
            )}
            {item.starred && !(showQuickActions && availableQuickActions.includes("star")) && (
              <span className="entry-star-slot" title="已收藏" aria-label="已收藏">
                <Icon name="star" size={12} fill="currentColor" color="#f59e0b" />
              </span>
            )}
            <span className="entry-time">{formatTime(item.createdAt)}</span>
          </div>
        </div>
        <EntryBody
          item={item}
          fullText={detail?.text ?? item.text ?? ""}
          textLoading={!!item.textTruncated && !detail && detailLoading}
          textError={!!item.textTruncated && !detail && detailError}
        />
        {tags.length > 0 && (
          <div
            className="entry-tags"
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 4,
              marginTop: 6,
            }}
          >
            {tags.map((tag) => (
              <span
                key={tag}
                className="entry-tag-chip"
                style={{
                  padding: "1px 6px",
                  borderRadius: 5,
                  background: "var(--ant-color-primary-bg, rgba(37,99,235,0.08))",
                  color: "var(--ant-color-primary, #2563eb)",
                  fontSize: 10.5,
                  lineHeight: 1.5,
                }}
              >
                {tag}
              </span>
            ))}
          </div>
        )}
      </div>
      </Dropdown>

      {/* 编辑文本弹窗 */}
      <Modal
        title="编辑文本"
        open={editing}
        okText="保存"
        cancelText="取消"
        onOk={async () => {
          try {
            await historyUpdateText(item.id, editText);
            setEditing(false);
            onUpdated();
          } catch (e) {
            void message.error(`保存文本失败，${String(e)}`);
          }
        }}
        onCancel={() => setEditing(false)}
        width={420}
      >
        <Input.TextArea
          rows={5}
          value={editText}
          onChange={(e) => setEditText(e.target.value)}
        />
      </Modal>

      {/* 备注弹窗 */}
      <Modal
        title="备注"
        open={remarking}
        okText="保存"
        cancelText="取消"
        confirmLoading={savingRemark}
        onOk={async () => {
          setSavingRemark(true);
          try {
            await historyUpdateRemark(item.id, remarkText.trim() || null);
            setRemarking(false);
            onUpdated();
          } catch (error) {
            console.error("备注保存失败", error);
            void message.error("备注保存失败");
          } finally {
            setSavingRemark(false);
          }
        }}
        onCancel={() => setRemarking(false)}
        width={380}
      >
        <Input
          value={remarkText}
          onChange={(e) => setRemarkText(e.target.value)}
          placeholder="备注(留空清除)"
        />
      </Modal>
    </>
  );
}

// 来源应用图标:优先用旧版缓存的本地图标,缺失/加载失败用通用设备图标
/// 设备平台 → 图标语义名。服务端 platform 值形如 Android / Windows / Web / iOS。
function platformIconName(platform: string | null): IconName {
  const p = (platform ?? "").toLowerCase();
  if (p.includes("android") || p.includes("ios") || p.includes("phone") || p.includes("mobile")) {
    return "smartphone";
  }
  if (p.includes("web") || p.includes("browser") || p.includes("linux") || p.includes("mac")) {
    // 网页端与其它类 Unix 归到「网页/通用」图标;Windows 走默认笔记本
    return p.includes("web") || p.includes("browser") ? "globe" : "laptop";
  }
  return "laptop";
}

function SourceIcon({ item }: { item: HistoryItem }) {
  const [failedSource, setFailedSource] = useState<string | null>(null);
  useEffect(() => { setFailedSource(null); }, [item.sourceAppIcon, item.sourceAppPath]);
  if (item.sourceAppIcon && failedSource !== item.sourceAppIcon) {
    return (
      <img
        className="app-icon"
        src={imageSrc(item.sourceAppIcon)}
        alt=""
        width={16}
        height={16}
        onError={() => setFailedSource(item.sourceAppIcon ?? null)}
      />
    );
  }
  // 没有来源应用图标(远端条目):按设备平台区分手机/电脑/网页
  return <Icon name={platformIconName(item.devicePlatform)} size={16} />;
}

// 向上预览时为标题行留出 24px，翻转到下方时保留默认的 12px 间距。
const entryPreviewAlign: TooltipProps["align"] = { offset: [0, -24], targetOffset: [0, 12] };
const entryPreviewTooltipStyles: NonNullable<TooltipProps["styles"]> = {
  root: {
    "--antd-arrow-background-color": "var(--ant-color-bg-elevated, #fff)",
    maxWidth: "min(560px, calc(100vw - 24px))",
  } as CSSProperties,
  body: {
    padding: 10,
    borderRadius: 10,
    border: "1px solid var(--ant-color-border, #d9d9d9)",
    background: "var(--ant-color-bg-elevated, #fff)",
    color: "var(--ant-color-text, #333)",
    boxShadow: "0 8px 24px rgba(0, 0, 0, 0.18)",
    userSelect: "auto",
  },
};

function EntryBody({
  item, fullText, textLoading, textError,
}: {
  item: HistoryItem;
  fullText: string;
  textLoading: boolean;
  textError: boolean;
}) {
  if (item.entryType === "Image") {
    if (!item.imagePath && !item.imageRef && item.oversized) {
      return (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "10px 8px",
            borderRadius: 6,
            background: "rgba(128,128,128,0.06)",
            border: "1px dashed rgba(128,128,128,0.28)",
            fontSize: 12,
            color: "var(--ant-color-text-tertiary, #999)",
          }}
        >
          <Icon name="image" size={14} />
          图片超过 10MB，无法生成预览
        </div>
      );
    }
    return item.imagePath || item.imageRef ? <HistoryImage key={item.id} item={item} /> : (
      <span style={{ fontSize: 13, color: "var(--ant-color-text-tertiary, #999)" }}>[图片(远端,待下载)]</span>
    );
  }
  if (item.entryType === "File") {
    // 脏数据兜底:历史库里可能残留 file_paths 为空的旧条目
    if (item.files.length === 0) {
      return (
        <span style={{ fontSize: 13, color: "var(--ant-color-text-tertiary, #999)" }}>
          [文件记录已失效]
        </span>
      );
    }
    // 与 WinUI 版一致:整条只渲染一张卡片,首个文件名 + 「等 N 项」,
    // 完整路径清单放 Tooltip —— 不再平铺多个 chip(平铺会把文件名挤断)。
    const first = item.files[0];
    const hasRest = item.files.length > 1;
    const tooltipLines = item.files.slice(0, 10).map((f) => f.path);
    const tooltip =
      item.files.length > 10
        ? `${tooltipLines.join("\n")}\n… 其余 ${item.files.length - 10} 项`
        : tooltipLines.join("\n");
    const sizeText =
      !first.isDirectory && first.sizeBytes > 0 ? formatSize(first.sizeBytes) : "";

    return (
      <Tooltip title={<span style={{ whiteSpace: "pre-line" }}>{tooltip}</span>} align={entryPreviewAlign} mouseEnterDelay={0.4}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            maxWidth: "100%",
            padding: "8px 12px",
            borderRadius: 8,
            border: "1px solid var(--ant-color-border-secondary, rgba(128,128,128,0.18))",
            background: "var(--entry-bg)",
          }}
        >
          <span style={{ display: "inline-flex", flexShrink: 0, color: "var(--ant-color-primary, #2563EB)" }}>
            {first.isDirectory
              ? <Icon name="folderOpen" size={16} />
              : <FileTypeIcon fileName={first.name || first.path} size={16} />}
          </span>
          {/* 主文件名:单行 + 省略号,不换行也不硬裁切 */}
          <span
            style={{
              fontSize: 14,
              fontWeight: 600,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              minWidth: 0,
            }}
          >
            {first.name || first.path}
          </span>
          {/* 多个文件时提示总数 */}
          {hasRest && (
            <span
              style={{
                fontSize: 12,
                flexShrink: 0,
                color: "var(--ant-color-text-tertiary, #999)",
              }}
            >
              等 {item.files.length} 项
            </span>
          )}
          {/* 大小(取不到时不显示,避免误报 0 B) */}
          {sizeText && (
            <span
              style={{
                fontSize: 12,
                flexShrink: 0,
                color: "var(--ant-color-text-tertiary, #999)",
              }}
            >
              {sizeText}
            </span>
          )}
        </div>
      </Tooltip>
    );
  }
  return (
    <EntryText
      item={item}
      fullText={fullText}
      loading={textLoading}
      error={textError}
    />
  );
}

const CODE_TOKEN_CLASS: Record<CodeTokenKind, string> = {
  plain: "",
  comment: "entry-code-comment",
  string: "entry-code-string",
  number: "entry-code-number",
  keyword: "entry-code-keyword",
  literal: "entry-code-literal",
  tag: "entry-code-tag",
  punct: "entry-code-punct",
};

function EntryPreview({
  text, loading, error,
}: {
  text: string;
  loading: boolean;
  error: boolean;
}) {
  // Keep the entire value readable without creating thousands of token spans.
  const language = useMemo(() => loading || text.length > 80_000 ? null : detectCodeLanguage(text), [loading, text]);
  const tokens = useMemo(() => language ? tokenizeCode(text) : null, [language, text]);
  const metrics = useMemo(() => measureText(text), [text]);

  if (loading) {
    return (
      <div className="entry-preview-tooltip">
        <div className="entry-preview-loading">
          <Spin size="small" />
          <span>正在加载完整内容…</span>
        </div>
      </div>
    );
  }

  return (
    <div className="entry-preview-tooltip">
      <div className="entry-preview-scroll">
        {language && tokens ? (
          <pre className="entry-code-preview" data-language={language}>
            <code>
              {tokens.map((token, index) => (
                <span key={index} className={CODE_TOKEN_CLASS[token.kind]}>{token.value}</span>
              ))}
            </code>
          </pre>
        ) : (
          <div className="entry-preview-text">{text}</div>
        )}
      </div>
      {error && (
        <div className="entry-tooltip-notice">完整内容加载失败，移出后重新悬停可重试</div>
      )}
      <div
        className="entry-tooltip-meta"
        data-lines={metrics.lines}
        data-characters={metrics.characters}
      >
        <span className={language ? "entry-tooltip-language" : undefined}>{language ?? "文本"}</span>
        <span>{metrics.lines} 行</span>
        <span>{metrics.characters} 字</span>
      </div>
    </div>
  );
}

function EntryText({
  item, fullText, loading, error,
}: {
  item: HistoryItem;
  fullText: string;
  loading: boolean;
  error: boolean;
}) {
  const text = item.text ?? "";
  const remark = item.remark?.trim();
  const lineBreak = text.search(/[\r\n\u2028\u2029]/);
  const firstLine = lineBreak < 0 ? text : text.slice(0, lineBreak);
  const hasMore = lineBreak >= 0 || item.textTruncated;
  const preview = hasMore && !firstLine.endsWith("…") ? firstLine + "…" : firstLine;
  const { ref, truncated } = useTextOverflow<HTMLSpanElement>(preview);
  return (
    <Tooltip
      title={hasMore || truncated
        ? <EntryPreview text={fullText} loading={loading} error={error} />
        : null}
      placement="top"
      align={entryPreviewAlign}
      color="var(--ant-color-bg-elevated, #fff)"
      mouseEnterDelay={0.4}
      mouseLeaveDelay={0.15}
      styles={{
        root: { maxWidth: "min(560px, calc(100vw - 24px))" },
        body: { padding: 10, userSelect: "auto" },
      }}
    >
      <div className={`entry-text${remark ? " has-remark" : ""}`}>
        <div className="entry-text-content">
          {item.isLink && <Icon name="link" size={13} style={{ flexShrink: 0 }} />}
          <span ref={ref} className="entry-text-value">{preview || "\u00a0"}</span>
        </div>
        {remark && (
          <div className="entry-remark-overlay">
            <Icon name="stickyNote" size={12} style={{ flexShrink: 0 }} />
            <span className="entry-remark-value">{remark}</span>
          </div>
        )}
      </div>
    </Tooltip>
  );
}

function formatTime(ms: number): string {
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  }
  return d.toLocaleDateString("zh-CN", { month: "numeric", day: "numeric" });
}

function formatSize(bytes: number): string {
  // 脏数据兜底:历史库可能存在 file_paths 为空的旧条目,字段缺失会变成
  // undefined/NaN,直接算会输出 "NaN GB"。
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${trim(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${trim(mb)} MB`;
  return `${trim(mb / 1024)} GB`;
}

const trim = (v: number) => v.toFixed(v < 10 ? 1 : 0).replace(/\.0$/, "");

function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}
