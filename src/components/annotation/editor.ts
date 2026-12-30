// Konva 标注编辑器:严格对齐 flashot(src/annotation/types.ts + Toolbar.tsx)。
// select 为默认态，再次点击当前工具也可回到选择态。
// 底图:选区物理像素画布(用于马赛克/模糊/放大镜烘焙)。
// 导出:stage.toDataURL 含效果层,隐藏节点自动跳过,透明 PNG 供 Rust 合成。
import Konva from "konva";
import { resolveFontStack } from "./fonts";

export type Tool =
  | "select"
  | "draw"
  | "laser"
  | "line"
  | "arrow"
  | "rect"
  | "ellipse"
  | "text"
  | "blur"
  | "highlight"
  | "spotlight"
  | "marker"
  | "magnifier"
  | "eraser";

export interface AnnotationSelection {
  tool: Tool;
  config: AnnotationConfig;
}

/// flashot AnnotationStyle 的对齐子集
export interface AnnotationConfig {
  color: string;
  strokeWidth: number; // 1-20
  lineShape: "straight" | "wavy";
  lineStyle: "solid" | "dotted" | "dashed";
  arrowStyle: "v-shape" | "filled-triangle";
  arrowDirection: "forward" | "reverse" | "both";
  shapeLines: Partial<Record<Tool, "solid" | "dotted" | "dashed">>;
  rectRadius: number;
  blurShape: "rect" | "circle";
  textBackground: string;
  outlineColor: string;
  outlineWidth: number;
  fill: "hollow" | "solid";
  fontSize: number; // 1-72
  fontFamily: string; // system-ui 或本机字体名(flashot fonts.ts 对齐)
  blurMode: "mosaic" | "gaussian";
  blurIntensity: number; // 4-30
  highlightMode: "freehand" | "straight";
  spotlightShape: "rect" | "circle";
  /// 橡皮模式:pixel = 像素擦除(擦掉笔画经过处) | stroke = 整笔擦除(点/划到哪条线整条删除)
  eraserMode: "pixel" | "stroke";
}

/// flashot PRESET_COLORS
export const PRESET_COLORS = [
  "#ff0000", "#ff6600", "#ffcc00", "#33cc33", "#0099ff",
  "#6633ff", "#cc00cc", "#ffffff", "#999999", "#000000",
];

export const DEFAULT_CONFIG: AnnotationConfig = {
  color: "#ff0000",
  strokeWidth: 4,
  lineShape: "straight",
  lineStyle: "solid",
  arrowStyle: "v-shape",
  arrowDirection: "forward",
  shapeLines: {},
  rectRadius: 0,
  blurShape: "rect",
  textBackground: "transparent",
  outlineColor: "#000000",
  outlineWidth: 0,
  fill: "hollow",
  fontSize: 24,
  fontFamily: "system-ui",
  blurMode: "mosaic",
  blurIntensity: 10,
  highlightMode: "freehand",
  spotlightShape: "rect",
  eraserMode: "pixel",
};

const HIGHLIGHT_OPACITY = 0.35;
const TEXT_PADDING_X = 4;
const TEXT_PADDING_Y = 3;
const BOX_PADDING = 4;
const CORNERS = ["top-left", "top-right", "bottom-left", "bottom-right"];
const BOX_ANCHORS = [...CORNERS, "top-center", "bottom-center", "middle-left", "middle-right"];

/// 工具光标:内嵌 SVG data URI(白描边 + 深色填充,深浅背景都清晰)。
/// 热点坐标(6 6)指向笔尖/箭嘴,保证"落点即笔尖"。
const CURSORS = {
  pen: `url("data:image/svg+xml;utf8,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<path d="M3 21l3.5-1 11-11a2.1 2.1 0 0 0-3-3l-11 11L3 21z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/>' +
    '<path d="M14.5 6.5l3 3" stroke="#111" stroke-width="1.2"/>' +
    '</svg>'
  )}") 3 21, crosshair`,
  highlighter: `url("data:image/svg+xml;utf8,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<path d="M4 20h5l9-9-5-5-9 9v5z" fill="#fff23b" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/>' +
    '<path d="M13 6l5 5" stroke="#111" stroke-width="1.2"/>' +
    '</svg>'
  )}") 3 20, crosshair`,
  arrow: `url("data:image/svg+xml;utf8,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<path d="M3 21L20 4M20 4h-6M20 4v6" fill="none" stroke="#fff" stroke-width="3.4" stroke-linecap="round"/>' +
    '<path d="M3 21L20 4M20 4h-6M20 4v6" fill="none" stroke="#111" stroke-width="1.6" stroke-linecap="round"/>' +
    '</svg>'
  )}") 3 21, crosshair`,
  line: `url("data:image/svg+xml;utf8,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<path d="M3 20L21 5" stroke="#fff" stroke-width="3.4" stroke-linecap="round"/>' +
    '<path d="M3 20L21 5" stroke="#111" stroke-width="1.6" stroke-linecap="round"/>' +
    '</svg>'
  )}") 3 20, crosshair`,
  cross: "crosshair",
  eraser: "crosshair",
  // 像素擦除:圆圈光标由 eraserCircleCursor() 按笔宽动态生成(此处占位)
  eraserCircle: "crosshair",
  // 整笔擦除:橡皮图标(热点在橡皮擦头左下)
  eraserIcon: `url("data:image/svg+xml;utf8,${encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24">' +
    '<path d="M6 17l6-6 5 5-3 3H8l-2-2z" fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/>' +
    '<path d="M12 11l5-5 4 4-5 5" fill="#fca5a5" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/>' +
    '</svg>'
  )}") 4 18, crosshair`,
} as const;

/// 标号光标:红色圆底 + 白色数字(与画布上的标号样式一致),热点在圆心。
function markerCursor(num: number, color: string): string {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28" viewBox="0 0 28 28">' +
    `<circle cx="14" cy="14" r="11" fill="${color}" stroke="#fff" stroke-width="2"/>` +
    `<text x="14" y="14" text-anchor="middle" dominant-baseline="central"` +
    ` font-family="system-ui,sans-serif" font-size="13" font-weight="700" fill="#fff">${num}</text>` +
    '</svg>';
  return `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}") 14 14, crosshair`;
}

export const ERASER_SCALE = 4;

/// 像素擦除的光标、面板和绘制使用同一直径。
function eraserCircleCursor(strokeWidth: number): string {
  const d = strokeWidth * ERASER_SCALE;
  const pad = 2;
  const size = d + pad * 2;
  const c = size / 2;
  const r = d / 2;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<circle cx="${c}" cy="${c}" r="${r}" fill="rgba(255,255,255,0.12)" stroke="#111" stroke-width="1.4"/>` +
    `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="#fff" stroke-width="0.8"/>` +
    '</svg>';
  return `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}") ${c} ${c}, crosshair`;
}

/// 按工具返回 CSS cursor。
/// 绘图类工具用对应形状(笔/荧光笔/箭头/直线),其余用十字。
function cursorForTool(tool: Tool): string {
  switch (tool) {
    case "select": return "inherit";
    case "text": return CURSORS.cross;
    case "draw": return CURSORS.pen;
    case "highlight": return CURSORS.highlighter;
    case "arrow": return CURSORS.arrow;
    case "line": return CURSORS.line;
    case "eraser": return CURSORS.eraser;
    default: return CURSORS.cross;
  }
}

type ShapeRecord =
  | { node: Konva.Node; kind: "add" }
  | { node: Konva.Text; kind: "editText"; before: string; after: string }
  | { nodes: Konva.Node[]; kind: "hide" };

export class AnnotationEditor {
  private stage: Konva.Stage;
  private layer: Konva.Layer;
  private effectsLayer: Konva.Layer;
  /// 选区物理像素底图(马赛克/模糊/放大镜的像素来源)
  private baseCanvas: HTMLCanvasElement;
  private scale: number;
  private width: number;
  private height: number;
  private tool: Tool = "select";
  private config: AnnotationConfig = { ...DEFAULT_CONFIG };
  private records: ShapeRecord[] = [];
  private redoStack: ShapeRecord[] = [];
  private drawing: Konva.Node | null = null;
  private drawStart = { x: 0, y: 0 };
  private mosaicCache: HTMLCanvasElement | null = null;
  private mosaicCell = 0;
  private blurCache: HTMLCanvasElement | null = null;
  private blurPx = 0;
  private transformer: Konva.Transformer;
  private selected: Konva.Node | null = null;
  private selection: AnnotationSelection | null = null;
  private clickTarget: Konva.Node | null = null;
  private textInput: HTMLTextAreaElement | null = null;
  private overflowHint: HTMLDivElement | null = null;
  private overflowFrame = 0;
  private activeText: Konva.Text | null = null;
  private markerCounter = 1;
  /// 单次整笔擦除命中的对象，松手时合成一条撤销记录。
  private erasedNodes: Konva.Node[] = [];
  /// 整笔擦除的虚线轨迹(记录拖动路径,松手即消失;不入撤销/导出)
  private eraserTrail: Konva.Line | null = null;
  private onShapeEnd?: () => void;

  constructor(
    container: HTMLDivElement,
    baseCanvas: HTMLCanvasElement,
    width: number,
    height: number,
    scale: number,
    onShapeEnd?: () => void,
    private onSelectionChange?: (selection: AnnotationSelection | null) => void,
  ) {
    this.baseCanvas = baseCanvas;
    this.scale = scale;
    this.width = width;
    this.height = height;
    this.onShapeEnd = onShapeEnd;
    this.stage = new Konva.Stage({ container, width, height });
    this.effectsLayer = new Konva.Layer();
    this.layer = new Konva.Layer();
    this.transformer = new Konva.Transformer({
      rotateEnabled: true,
      rotateAnchorOffset: 24,
      rotationSnaps: [0, 90, 180, 270],
      keepRatio: false,
      enabledAnchors: CORNERS,
      boundBoxFunc: (previous, next) => {
        if (!(this.selected instanceof Konva.Text) || !this.selected.getAttr("__textBox")) return next;
        const min = this.selected.fontSize() + 2 * this.selected.padding();
        return next.width < min || next.height < min ? previous : next;
      },
      anchorSize: 8,
      borderStroke: "#2563eb",
      anchorStroke: "#2563eb",
      anchorFill: "#fff",
    });
    this.stage.add(this.effectsLayer);
    this.stage.add(this.layer);
    this.layer.add(this.transformer);

    // 拖到截图边界外也要收到松手事件。
    const content = this.stage.getContent();
    content.addEventListener("pointerdown", e => {
      if ((this.tool === "text" || this.tool === "eraser") && e.button === 0) content.setPointerCapture(e.pointerId);
    });
    this.stage.on("dblclick dbltap", e => {
      if ((this.tool === "text" || this.tool === "select") && e.target instanceof Konva.Text
        && e.target.getParent() === this.layer && e.target.getAttr("__textBox")) {
        this.spawnTextInput(e.target, false);
      }
    });
    this.stage.on("mousedown touchstart", (e) => this.onDown(e));
    this.stage.on("mousemove touchmove", (e) => this.onMove(e));
    this.stage.on("mouseup touchend", (e) => {
      if (this.tool === "eraser" || ((this.tool === "line" || this.tool === "text") && this.drawing)) this.onMove(e);
      this.onUp();
    });
    this.stage.on("contextmenu", (e) => e.evt.preventDefault());
  }

  /** 调整截取范围，保留标注、选中状态和历史记录。偏移量使用逻辑像素。 */
  updateViewport(baseCanvas: HTMLCanvasElement, width: number, height: number, dx: number, dy: number) {
    this.textInput?.blur();
    this.baseCanvas = baseCanvas;
    this.width = width;
    this.height = height;
    this.mosaicCache = null;
    this.blurCache = null;
    if (dx || dy) {
      // 包括撤销后暂时隐藏的节点。Transformer 会跟随目标自动更新。
      for (const node of this.layer.getChildren()) {
        if (node !== this.transformer) node.move({ x: dx, y: dy });
      }
    }
    for (const node of this.effectsLayer.getChildren()) {
      if (dx || dy) node.move({ x: dx, y: dy });
      if (node instanceof Konva.Shape && node.getAttr("__tool") === "blur") {
        const intensity = node.getAttr("__blurIntensity");
        const pattern = node.getAttr("__blurMode") === "mosaic"
          ? this.mosaicPattern(intensity) : this.blurPattern(intensity);
        node.fillPatternImage(pattern as unknown as HTMLImageElement);
        node.fillPatternOffset(node.position());
      } else if (node instanceof Konva.Group && node.getAttr("__tool") === "spotlight") {
        node.getChildren()[0].setAttrs({ x: -node.x(), y: -node.y(), width, height });
      } else if (node instanceof Konva.Group && node.getAttr("__magnifierStart")) {
        const img = node.findOne<Konva.Image>("Image");
        if (img) {
          img.image(baseCanvas);
          img.cropX(img.cropX() + dx * this.scale);
          img.cropY(img.cropY() + dy * this.scale);
        }
      }
    }
    this.stage.size({ width, height });
  }

  setTool(tool: Tool) {
    if (tool !== this.tool) {
      if (this.tool === "eraser") this.onUp();
      this.textInput?.blur();
      if (this.tool === "text") this.clearSelection();
      this.activeText = tool === "text" && this.selected instanceof Konva.Text ? this.selected : null;
    }
    if (this.tool === "select" && tool !== "select") this.clearSelection();
    this.tool = tool;
    this.refreshCursor();
    // layer 始终监听:整笔擦除依赖 Konva hit graph(getIntersection)。
    // 图形本身不绑点击处理,拖动由 draggable 单独控制,不会干扰绘制。
    this.layer.listening(true);
    this.effectsLayer.listening(true);
  }

  /// 刷新光标(标号工具需带当前编号;橡皮按模式区分)
  private refreshCursor() {
    let cursor: string;
    if (this.tool === "marker") {
      cursor = markerCursor(this.markerCounter, this.config.color);
    } else if (this.tool === "eraser") {
      // 像素擦除 → 圆形光圈光标;整笔擦除 → 橡皮图标
      cursor = this.config.eraserMode === "stroke"
        ? CURSORS.eraserIcon
        : eraserCircleCursor(this.config.strokeWidth);
    } else {
      cursor = cursorForTool(this.tool);
    }
    this.stage.container().style.cursor = cursor;
  }

  setConfig(cfg: Partial<AnnotationConfig>) {
    const previous = this.config;
    this.config = { ...this.config, ...cfg };
    const { fontFamily, fontSize, color } = this.config;
    // 在贴图窗口中，点击独立工具条会先触发输入框失焦。保留这段文字的编辑目标。
    if ((this.tool === "text" || this.textInput) && this.activeText?.isVisible()) {
      if (previous.fontFamily !== fontFamily) this.activeText.fontFamily(resolveFontStack(fontFamily));
      if (previous.fontSize !== fontSize) this.activeText.fontSize(fontSize);
      if (previous.color !== color) this.activeText.fill(color);
      if (previous.textBackground !== this.config.textBackground || previous.outlineColor !== this.config.outlineColor
        || previous.outlineWidth !== this.config.outlineWidth) this.styleText(this.activeText);
    }
    // 光标随工具状态更新(标号编号/颜色、橡皮模式)
    if (this.tool === "marker" || this.tool === "eraser") this.refreshCursor();
    // 选中图形时实时应用样式
    if (this.selected && !this.selection && this.selected !== this.activeText) this.applyStyleToNode(this.selected);
    if (this.textInput && this.activeText) this.styleInput(this.textInput, this.activeText);
  }

  /// 载入已有标注层(继续编辑):作为底层背景图铺入,不参与选择/撤销,
  /// 但会随导出一并输出,视觉与保存结果与历史标注一致。
  loadAnnotationImage(src: string | HTMLImageElement): Promise<void> {
    return new Promise((resolve, reject) => {
      const finish = (img: HTMLImageElement) => {
        const node = new Konva.Image({
          image: img,
          width: this.width,
          height: this.height,
          listening: false,
          name: "loaded-annotation",
        });
        // 放到 both layers 的最底部,保证新绘制内容在上方
        node.moveToBottom();
        // effectsLayer 必须在下,所以放到 layer 底部即可(两 layer 按添加顺序堆叠)
        this.layer.add(node);
        this.layer.batchDraw();
        resolve();
      };
      if (typeof src === "string") {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = () => finish(img);
        img.onerror = () => reject(new Error("标注层图片加载失败"));
        img.src = src;
      } else {
        finish(src);
      }
    });
  }

  /// 把已加载的标注背景图并入导出结果(导出时 stage 会自然包含它)
  hasLoadedAnnotation(): boolean {
    return this.layer.find(".loaded-annotation").length > 0;
  }

  /// 箭头几何统一布局(绘制/改样式共用,保证粗细变化时头部同步缩放)
  /// 实心三角 → 主干连底边中心;V 形 → 主干连尖端
  private layoutArrow(
    shaft: Konva.Line,
    head: Konva.Line,
    x0: number, y0: number, x1: number, y1: number,
    cfg: AnnotationConfig,
  ) {
    if (cfg.arrowDirection === "reverse") {
      [x0, x1] = [x1, x0];
      [y0, y1] = [y1, y0];
    }
    const dx = x1 - x0, dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 1) return;
    const ux = dx / len, uy = dy / len;
    // 头部尺寸:随粗细非线性增长(粗线上三角按视觉比例放大,否则显得又短又窄)
    const w = cfg.strokeWidth;
    const both = cfg.arrowDirection === "both";
    const headLen = Math.min(12 + w * 2.6 + w * w * 0.16, len * (both ? 0.4 : 0.8));
    const halfW = 5 + w * 1.1 + w * w * 0.05;
    const bx = x1 - ux * headLen, by = y1 - uy * headLen;
    const px = -uy, py = ux;
    const filled = cfg.arrowStyle === "filled-triangle";
    const shaftEnd = filled ? { x: bx, y: by } : { x: x1, y: y1 };
    const trim = both && filled ? headLen : 0;
    shaft.points([x0 + ux * trim, y0 + uy * trim, shaftEnd.x, shaftEnd.y]);
    shaft.setAttrs(this.lineStrokeStyle("arrow", cfg));
    shaft.stroke(cfg.color);
    shaft.strokeWidth(cfg.strokeWidth);
    head.points(filled
      ? [x1, y1, bx + px * halfW, by + py * halfW, bx - px * halfW, by - py * halfW]
      : [bx + px * halfW, by + py * halfW, x1, y1, bx - px * halfW, by - py * halfW]);
    head.closed(filled);
    head.fill(filled ? cfg.color : undefined);
    head.stroke(filled ? undefined : cfg.color);
    head.strokeWidth(filled ? 0 : Math.max(1.5, cfg.strokeWidth * 0.8));
    // 第二个箭头以线段中点为中心旋转 180 度。
    const parent = head.getParent() as Konva.Group;
    parent.setAttr("__arrowDirection", cfg.arrowDirection);
    let tail = parent.getChildren()[2] as Konva.Line | undefined;
    if (both) {
      if (!tail) {
        tail = new Konva.Line({ rotation: 180, lineCap: "round", lineJoin: "round" });
        parent.add(tail);
      }
      tail.setAttrs({ visible: true, x: x0 + x1, y: y0 + y1, points: head.points(), closed: filled,
        fill: head.fill(), stroke: head.stroke(), strokeWidth: head.strokeWidth() });
    } else tail?.hide();
  }

  private styleInput(input: HTMLTextAreaElement, node: Konva.Text) {
    Object.assign(input.style, {
      background: node.getAttr("__background") || "transparent", color: node.fill(),
      font: `${node.fontStyle()} ${node.fontSize()}px/${node.lineHeight()} ${node.fontFamily()}`,
      webkitTextStroke: `${node.strokeWidth()}px ${node.stroke() || "transparent"}`, paintOrder: "stroke fill",
    });
    this.checkTextOverflow();
  }

  private styleText(text: Konva.Text, config = this.config) {
    const { textBackground, outlineWidth, outlineColor } = config;
    text.setAttrs({ __background: textBackground, stroke: outlineWidth ? outlineColor : undefined,
      strokeWidth: outlineWidth, fillAfterStrokeEnabled: true });
    this.attachTextBackground(text);
  }

  private attachTextBackground(text: Konva.Text) {
    // 背景随文字一起移动、旋转和撤销。场景函数不进 JSON，恢复对象时重新绑定。
    text.sceneFunc((ctx, node) => {
      const bg = node.getAttr("__background");
      if (bg && bg !== "transparent") {
        ctx.save();
        ctx.setAttr("fillStyle", bg);
        if (node.getAttr("__textBox")) ctx.fillRect(0, 0, node.width(), node.height());
        else ctx.fillRect(-TEXT_PADDING_X, -TEXT_PADDING_Y,
          node.width() + 2 * TEXT_PADDING_X, node.height() + 2 * TEXT_PADDING_Y);
        ctx.restore();
      }
      node._sceneFunc(ctx as Parameters<Konva.Text["_sceneFunc"]>[0]);
    });
  }

  private applyStyleToNode(node: Konva.Node, c = this.config) {
    if (node instanceof Konva.Text) {
      node.fontSize(c.fontSize);
      node.fill(c.color);
      node.fontFamily(resolveFontStack(c.fontFamily));
      this.styleText(node, c);
      if (this.textInput && this.activeText === node) this.styleInput(this.textInput, node);
    } else if (node instanceof Konva.Group && node.getAttr("__nodeType") === "arrow") {
      const shaft = node.getChildren()[0] as Konva.Line;
      const head = node.getChildren()[1] as Konva.Line;
      const anchor = node.getAttr("__arrowAnchor") as { x0: number; y0: number; x1: number; y1: number } | undefined;
      if (anchor) {
        this.layoutArrow(shaft, head, anchor.x0, anchor.y0, anchor.x1, anchor.y1, c);
      }
      node.getLayer()?.batchDraw();
    } else if (node instanceof Konva.Group && node.getAttr("__nodeType") === "marker") {
      const [bubble, label] = node.getChildren();
      node.setAttr("__penWidth", c.strokeWidth);
      const r = Math.max(12, c.strokeWidth * 3);
      bubble.setAttrs({ fill: c.color, radius: r });
      label.setAttrs({ x: -r, y: -r, width: r * 2, height: r * 2, fontSize: Math.round(r * 1.15) });
    } else if (node instanceof Konva.Rect || node instanceof Konva.Ellipse) {
      if (node.getLayer() === this.layer) {
        node.stroke(c.color);
        node.strokeWidth(c.strokeWidth);
        node.setAttrs(this.lineStrokeStyle(node instanceof Konva.Rect ? "rect" : "ellipse", c));
        if (node instanceof Konva.Rect) node.cornerRadius(c.rectRadius);
        node.fill(c.fill === "solid" ? c.color : undefined);
      }
    } else if (node instanceof Konva.Line && node.getLayer() === this.layer) {
      node.stroke(c.color);
      const tool = node.getAttr("__tool");
      node.strokeWidth(tool === "highlight" ? Math.max(16, c.strokeWidth * 4) : c.strokeWidth);
      if (tool === "line" || tool === "draw") node.setAttrs(this.lineStrokeStyle(tool, c));
      if (tool === "line") {
        const pts = node.points();
        node.points(this.linePoints(pts[0], pts[1], pts[pts.length - 2], pts[pts.length - 1], c));
      }
      if (tool === "highlight") {
        node.setAttrs({ __penWidth: c.strokeWidth, __highlightMode: c.highlightMode });
        const path: number[] | undefined = node.getAttr("__path");
        if (c.highlightMode === "straight" && node.points().length > 4) {
          const pts = node.points();
          node.setAttr("__path", pts);
          node.points([...pts.slice(0, 2), ...pts.slice(-2)]);
        } else if (c.highlightMode === "freehand" && path) {
          node.points(path);
          node.setAttr("__path", undefined);
        }
      }
    }
    this.layer.batchDraw();
  }

  private lineStrokeStyle(tool: Tool = "line", config = this.config) {
    const w = Math.max(1, config.strokeWidth);
    const style = tool === "line" ? config.lineStyle : config.shapeLines?.[tool] ?? "solid";
    const dotted = style === "dotted";
    return {
      // 零长度虚线段配圆端点生成正圆;空数组显式清除旧线型。
      dash: dotted ? [0, w * 2.2] : style === "dashed" ? [w * 3, w * 2.2] : [],
      lineCap: dotted || (style === "solid" && tool === "draw") ? "round" as const : "butt" as const,
    };
  }

  // 1x 画布上，抗锯齿会将相邻的 1px 圆点连成短线。只在这个分辨率对齐像素中心。
  private attachLineRenderer(line: Konva.Line) {
    line.hitFunc((ctx, shape) => shape._sceneFunc(ctx));
    line.sceneFunc((ctx, shape) => {
      if (shape.strokeWidth() !== 1 || shape.dash()?.[0] !== 0 || ctx.getCanvas().getPixelRatio() !== 1) {
        shape._sceneFunc(ctx);
        return;
      }
      const points = shape.points();
      ctx.setAttr("fillStyle", shape.stroke());
      let offset = 0;
      for (let i = 2; i < points.length; i += 2) {
        const x = points[i - 2], y = points[i - 1];
        const dx = points[i] - x, dy = points[i + 1] - y;
        const length = Math.hypot(dx, dy);
        if (length === 0) continue;
        for (; offset < length; offset += 2.25) {
          ctx.fillRect(Math.floor(x + dx * offset / length), Math.floor(y + dy * offset / length), 1, 1);
        }
        offset -= length;
      }
    });
  }

  private linePoints(x0: number, y0: number, x1: number, y1: number, config = this.config): number[] {
    // Canvas 不描画完全重合的端点;极短路径让单击也留下一个圆点。
    if (x0 === x1 && y0 === y1 && config.lineStyle === "dotted") {
      return [x0, y0, x0 + 0.01, y0];
    }
    return config.lineShape === "wavy"
      ? this.wavyPoints(x0, y0, x1, y1, config.strokeWidth)
      : [x0, y0, x1, y1];
  }

  // ---- 效果底图缓存(按 intensity 重建) ----

  private mosaicPattern(cell: number): HTMLCanvasElement {
    if (this.mosaicCache && this.mosaicCell === cell) return this.mosaicCache;
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.ceil(this.width / cell));
    c.height = Math.max(1, Math.ceil(this.height / cell));
    const ctx = c.getContext("2d")!;
    ctx.drawImage(this.baseCanvas, 0, 0, c.width, c.height);
    const scaled = document.createElement("canvas");
    scaled.width = this.width;
    scaled.height = this.height;
    const sctx = scaled.getContext("2d")!;
    sctx.imageSmoothingEnabled = false;
    sctx.drawImage(c, 0, 0, scaled.width, scaled.height);
    this.mosaicCache = scaled;
    this.mosaicCell = cell;
    return scaled;
  }

  private blurPattern(px: number): HTMLCanvasElement {
    if (this.blurCache && this.blurPx === px) return this.blurCache;
    const c = document.createElement("canvas");
    c.width = this.width;
    c.height = this.height;
    const ctx = c.getContext("2d")!;
    // 边缘外扩绘制:避免 blur 滤镜把四周淡化成半透明(会让矩形边缘发黑/露底)
    const pad = px * 2;
    ctx.filter = `blur(${px}px)`;
    // 先把整块底图放大绘制到外扩区域,保证模糊后边缘仍有不透明像素
    ctx.drawImage(this.baseCanvas, -pad, -pad, this.width + pad * 2, this.height + pad * 2);
    ctx.filter = "none";
    this.blurCache = c;
    this.blurPx = px;
    return c;
  }

  // ---- 选择/删除 ----

  // 从对象本身读回样式，切换选中对象不改变下一笔的工具配置。
  private readSelection(node: Konva.Node): AnnotationSelection {
    const tool: Tool = node.getAttr("__tool") ?? node.getAttr("__nodeType");
    const config = { ...DEFAULT_CONFIG };
    const shape = (node instanceof Konva.Group ? node.getChildren()[0] : node) as Konva.Shape;
    if (node instanceof Konva.Text) {
      config.color = node.fill() as string;
      config.fontFamily = node.fontFamily().replace(/^"(.+)", sans-serif$/, "$1");
      config.fontSize = node.fontSize();
      config.textBackground = node.getAttr("__background") ?? "transparent";
      config.outlineWidth = node.strokeWidth();
      const outline = node.stroke();
      if (typeof outline === "string") config.outlineColor = outline;
    } else if (shape instanceof Konva.Circle) {
      config.color = shape.fill() as string;
      config.strokeWidth = node.getAttr("__penWidth") ?? Math.round(shape.radius() / 3);
    } else {
      const stroke = shape.stroke();
      if (typeof stroke === "string") config.color = stroke;
      config.strokeWidth = shape.strokeWidth();
      const dash = shape.dash();
      const style = !dash?.length ? "solid" : dash[0] === 0 ? "dotted" : "dashed";
      if (tool === "line" && node instanceof Konva.Line) {
        config.lineStyle = style;
        config.lineShape = node.points().length > 4 ? "wavy" : "straight";
      } else if (tool === "highlight" && node instanceof Konva.Line) {
        config.strokeWidth = node.getAttr("__penWidth") ?? shape.strokeWidth() / 4;
        config.highlightMode = node.getAttr("__highlightMode") ?? (node.points().length === 4 ? "straight" : "freehand");
      } else {
        config.shapeLines = { [tool]: style };
        if (node instanceof Konva.Rect || node instanceof Konva.Ellipse) {
          config.fill = node.fill() ? "solid" : "hollow";
          if (node instanceof Konva.Rect) config.rectRadius = Number(node.cornerRadius());
        } else if (node instanceof Konva.Group) {
          const [, head, tail] = node.getChildren();
          config.arrowStyle = head instanceof Konva.Line && head.closed() ? "filled-triangle" : "v-shape";
          config.arrowDirection = node.getAttr("__arrowDirection") ?? (tail?.visible() ? "both" : "forward");
        }
      }
    }
    return { tool, config };
  }

  updateSelection(patch: Partial<AnnotationConfig>) {
    if (!this.selected || !this.selection) return;
    const { tool, config } = this.selection;
    this.selection = { tool, config: { ...config, ...patch } };
    this.applyStyleToNode(this.selected, this.selection.config);
    this.transformer.forceUpdate();
    this.onSelectionChange?.(this.selection);
  }

  private selectionTarget(target: Konva.Node, pos: { x: number; y: number }): Konva.Node | null {
    // 优先命中真实笔迹。选中整组箭头、标号，跳过擦除轨迹和底图。
    if (target.getLayer() === this.layer) {
      const parent = target.getParent();
      const node: Konva.Node = parent instanceof Konva.Group ? parent : target;
      const tool = node.getAttr("__tool") ?? node.getAttr("__nodeType");
      if (tool && !["eraser", "magnifier", "spotlight", "blur"].includes(tool)) return node;
    }
    // 空心图形没有填充命中区。只在按下时按逆变换检查内部，保留橡皮的精确命中。
    const nodes = this.layer.getChildren();
    for (let i = nodes.length - 1; i >= 0; i--) {
      const node = nodes[i];
      if (!(node instanceof Konva.Rect || node instanceof Konva.Ellipse) || !node.visible()) continue;
      const { x, y } = node.getAbsoluteTransform().copy().invert().point(pos);
      if (node instanceof Konva.Rect
        ? x >= -3 && y >= -3 && x <= node.width() + 3 && y <= node.height() + 3
        : Math.hypot(x / (node.radiusX() + 3), y / (node.radiusY() + 3)) <= 1) return node;
    }
    return null;
  }

  private selectShape(node: Konva.Node) {
    if (this.selected && this.selected !== node) this.selected.draggable(false);
    this.selected = node;
    node.draggable(true);
    this.transformer.moveToTop();
    const boxed = node instanceof Konva.Text && node.getAttr("__textBox");
    this.transformer.enabledAnchors(boxed ? BOX_ANCHORS : CORNERS);
    this.transformer.flipEnabled(!boxed);
    this.transformer.ignoreStroke(!!boxed);
    this.transformer.rotateEnabled(node instanceof Konva.Text || node instanceof Konva.Rect || node instanceof Konva.Ellipse);
    this.transformer.nodes([node]);
    if (this.tool === "select" && this.onSelectionChange) {
      this.selection = this.readSelection(node);
      this.onSelectionChange(this.selection);
    }
    this.layer.batchDraw();
  }

  private clearSelection() {
    // 取消残留的 draggable,避免绘制/擦除模式下误拖图形
    this.selected?.draggable(false);
    this.selected = null;
    if (this.selection) {
      this.selection = null;
      this.onSelectionChange?.(null);
    }
    this.transformer.nodes([]);
    this.layer.batchDraw();
  }

  /// 整笔擦除虚线轨迹:把拖动路径画成虚线,松手后销毁
  private eraseAlongTrail(x: number, y: number) {
    if (!this.eraserTrail) {
      this.eraserTrail = new Konva.Line({
        points: [x, y],
        stroke: "rgba(255,255,255,0.9)",
        strokeWidth: 2,
        dash: [6, 4],
        listening: false,
        name: "eraser-trail",
        shadowColor: "#000",
        shadowBlur: 2,
        shadowOpacity: 0.8,
      });
      this.layer.add(this.eraserTrail);
      this.eraseAt(x, y);
    } else {
      const pts = this.eraserTrail.points();
      const x0 = pts[pts.length - 2], y0 = pts[pts.length - 1];
      // 快速划过细线时，相邻的指针事件可能落在笔迹两侧。
      const steps = Math.ceil(Math.max(Math.abs(x - x0), Math.abs(y - y0)));
      if (!steps) return;
      for (let i = 1; i <= steps; i++) {
        this.eraseAt(x0 + (x - x0) * i / steps, y0 + (y - y0) * i / steps);
      }
      pts.push(x, y);
      this.eraserTrail.points(pts);
    }
    this.layer.batchDraw();
  }

  /// 每个采样点只查一次命中图，沿父节点找到完整标注（例如箭头和标号）。
  private eraseAt(x: number, y: number) {
    const pos = { x, y };
    let node: Konva.Node | null = this.layer.getIntersection(pos)
      ?? (this.effectsLayer.hasChildren() ? this.effectsLayer.getIntersection(pos) : null);
    if (!node) return;
    while (node.getParent() instanceof Konva.Group) node = node.getParent()!;
    if (!node.visible() || node === this.transformer || node.hasName("loaded-annotation")
      || node.getAttr("__tool") === "eraser") return;
    node.hide();
    this.erasedNodes.push(node);
  }

  deleteSelected() {
    if (!this.selected) return;
    const node = this.selected;
    this.clearSelection();
    node.hide();
    this.recordHidden([node]);
  }

  // ---- 绘制事件 ----

  private onDown(e: Konva.KonvaEventObject<MouseEvent | TouchEvent>) {
    if (e.evt instanceof MouseEvent && e.evt.button !== 0) return;
    if (this.transformer.isAncestorOf(e.target)) {
      if (this.textInput && e.evt.cancelable) e.evt.preventDefault();
      return;
    }
    const pos = this.stage.getPointerPosition();
    if (!pos) return;
    const target = this.tool === "select" || (this.onSelectionChange && this.tool !== "eraser")
      ? this.selectionTarget(e.target, pos) : null;
    if (this.tool === "select" || (this.tool === "marker" && target && e.target !== this.stage)) {
      this.textInput?.blur();
      if (!target) {
        this.clearSelection();
      } else {
        this.setTool("select");
        const dragRegistered = target.draggable() && (target === e.target || target.isAncestorOf(e.target));
        this.selectShape(target);
        // 按下事件已冒泡至 Stage，首次选中时补登记拖动，仍沿用 Konva 的起拖阈值。
        if (!dragRegistered) target._createDragElement(e);
      }
      return;
    }
    // 绘制工具下单击旧对象进入选择，拖动仍能从原有笔迹上开始新标注。
    this.clickTarget = target;
    this.drawStart = { x: pos.x, y: pos.y };

    switch (this.tool) {
      case "draw":
      case "highlight": {
        const isHl = this.tool === "highlight";
        if (isHl && this.config.highlightMode === "straight") {
          // 两点直线高亮
          const node = new Konva.Line({
            points: [pos.x, pos.y, pos.x, pos.y],
            stroke: this.config.color,
            strokeWidth: Math.max(this.config.strokeWidth * 4, 16),
            opacity: HIGHLIGHT_OPACITY,
            lineCap: "square",
          });
          this.layer.add(node);
          this.drawing = node;
          break;
        }
        const line = new Konva.Line({
          points: [pos.x, pos.y],
          stroke: this.config.color,
          strokeWidth: isHl ? Math.max(this.config.strokeWidth * 4, 16) : this.config.strokeWidth,
          opacity: isHl ? HIGHLIGHT_OPACITY : 1,
          ...(isHl ? { lineCap: "square" as const } : this.lineStrokeStyle("draw")),
          lineJoin: "round",
          tension: 0.3,
        });
        this.layer.add(line);
        this.drawing = line;
        break;
      }
      case "line": {
        const node = new Konva.Line({
          points: this.linePoints(pos.x, pos.y, pos.x, pos.y),
          stroke: this.config.color,
          strokeWidth: this.config.strokeWidth,
          ...this.lineStrokeStyle(),
        });
        this.attachLineRenderer(node);
        this.layer.add(node);
        this.drawing = node;
        break;
      }
      case "blur": {
        const intensity = Math.max(4, this.config.blurIntensity);
        const img = this.config.blurMode === "mosaic" ? this.mosaicPattern(intensity) : this.blurPattern(intensity);
        const pattern = {
          x: pos.x, y: pos.y,
          __blurMode: this.config.blurMode,
          __blurIntensity: intensity,
          fillPatternImage: img as unknown as HTMLImageElement,
          fillPatternOffset: pos,
          fillPatternScaleX: 1,
          fillPatternScaleY: 1,
        };
        const rect = this.config.blurShape === "circle"
          ? new Konva.Ellipse({ ...pattern, radiusX: 0, radiusY: 0 })
          : new Konva.Rect({ ...pattern, width: 0, height: 0 });
        this.effectsLayer.add(rect);
        this.drawing = rect;
        break;
      }
      case "spotlight": {
        const group = new Konva.Group({ x: pos.x, y: pos.y });
        const mask = new Konva.Rect({
          x: -pos.x, y: -pos.y, width: this.width, height: this.height,
          fill: "rgba(0,0,0,0.62)",
        });
        const shape = this.config.spotlightShape === "circle"
          ? new Konva.Circle({ radius: 0, fill: "#fff", globalCompositeOperation: "destination-out" })
          : new Konva.Rect({ width: 0, height: 0, fill: "#fff", globalCompositeOperation: "destination-out" });
        group.add(mask);
        group.add(shape);
        this.effectsLayer.add(group);
        this.drawing = group;
        break;
      }
      case "marker": {
        // 编号气泡:点击放置,自动递增(flashot marker)
        const n = this.markerCounter++;
        const group = new Konva.Group({ x: pos.x, y: pos.y, __penWidth: this.config.strokeWidth });
        const r = Math.max(12, this.config.strokeWidth * 3);
        const bubble = new Konva.Circle({ radius: r, fill: this.config.color, stroke: "#fff", strokeWidth: 2 });
        // 编号居中:用 width/height + align/verticalAlign(offset 是锚点位秷,不是居中)
        const label = new Konva.Text({
          text: String(n),
          fill: "#fff",
          fontSize: Math.round(r * 1.15),
          fontStyle: "700",
          fontFamily: "system-ui, sans-serif",
          width: r * 2,
          height: r * 2,
          x: -r,
          y: -r,
          align: "center",
          verticalAlign: "middle",
          listening: false,
        });
        group.add(bubble);
        group.add(label);
        group.setAttr("__nodeType", "marker");
        this.layer.add(group);
        // 编号递增 → 光标徽章同步更新
        this.refreshCursor();
        this.records.push({ node: group, kind: "add" });
        this.redoStack = [];
        this.onShapeEnd?.();
        this.layer.batchDraw();
        return;
      }
      case "magnifier": {
        // 放大镜:拖出圆形区域,内容为该处 2x 放大(flashot magnifier)
        const clipRadius = { r: 5 };
        const outer = new Konva.Group({ x: pos.x, y: pos.y });
        outer.setAttr("__magnifierStart", { x: pos.x, y: pos.y });
        outer.setAttr("__clipRadius", clipRadius);
        const clip = new Konva.Group({
          clipFunc: (ctx) => {
            ctx.beginPath();
            ctx.arc(0, 0, clipRadius.r, 0, Math.PI * 2, false);
          },
        });
        const img = new Konva.Image({
          image: this.baseCanvas as unknown as CanvasImageSource,
          crop: { x: pos.x * this.scale, y: pos.y * this.scale, width: 10, height: 10 },
          width: 10, height: 10,
        });
        clip.add(img);
        // 无边框(按需求去掉描边圆环;仍保留 ring 节点用于拖拽时定位,但 stroke 透明)
        const ring = new Konva.Circle({
          radius: 5, stroke: "rgba(0,0,0,0)", strokeWidth: 0,
        });
        outer.add(clip);
        outer.add(ring);
        this.effectsLayer.add(outer);
        this.drawing = outer;
        break;
      }
      case "eraser": {
        if (!this.hasShapes()) return;
        if (this.config.eraserMode === "stroke") {
          this.eraseAlongTrail(pos.x, pos.y);
          return;
        }
        // 像素擦除:destination-out 笔画
        const line = new Konva.Line({
          points: [pos.x, pos.y],
          stroke: "rgba(0,0,0,1)",
          strokeWidth: this.config.strokeWidth * ERASER_SCALE,
          globalCompositeOperation: "destination-out",
          lineCap: "round",
          lineJoin: "round",
        });
        this.layer.add(line);
        this.drawing = line;
        break;
      }
      case "text": {
        if (e.evt.cancelable) e.evt.preventDefault();
        this.textInput?.blur();
        if (e.target instanceof Konva.Text && e.target.getParent() === this.layer) {
          this.activeText = e.target;
          this.selectShape(e.target);
          return;
        }
        this.clearSelection();
        this.activeText = null;
        const frame = new Konva.Rect({ ...pos, stroke: "#2563eb", strokeWidth: 1,
          dash: [4, 3], fill: "rgba(37,99,235,0.06)", listening: false });
        this.layer.add(frame);
        this.drawing = frame;
        return;
      }
      case "arrow": {
        // 自绘箭头:主干线 + 独立计算的头部(V 形/实心三角),完全可控
        const group = new Konva.Group();
        group.setAttr("__nodeType", "arrow");
        const shaft = new Konva.Line({
          points: [pos.x, pos.y, pos.x, pos.y],
          stroke: this.config.color,
          strokeWidth: this.config.strokeWidth,
          lineCap: "round",
        });
        const head = new Konva.Line({
          closed: this.config.arrowStyle === "filled-triangle",
          fill: this.config.arrowStyle === "filled-triangle" ? this.config.color : undefined,
          stroke: this.config.color,
          strokeWidth: this.config.strokeWidth,
          lineCap: "round",
          lineJoin: "round",
        });
        group.add(shaft);
        group.add(head);
        this.layer.add(group);
        this.drawing = group;
        break;
      }
      case "rect": {
        const node = new Konva.Rect({
          x: pos.x, y: pos.y,
          stroke: this.config.color, strokeWidth: this.config.strokeWidth,
          fill: this.config.fill === "solid" ? this.config.color : undefined,
          ...this.lineStrokeStyle("rect"),
          cornerRadius: this.config.rectRadius,
          width: 0, height: 0,
        });
        this.layer.add(node);
        this.drawing = node;
        break;
      }
      case "ellipse": {
        const node = new Konva.Ellipse({
          x: pos.x, y: pos.y,
          stroke: this.config.color, strokeWidth: this.config.strokeWidth,
          fill: this.config.fill === "solid" ? this.config.color : undefined,
          ...this.lineStrokeStyle("ellipse"),
          radiusX: 0, radiusY: 0,
        });
        this.layer.add(node);
        this.drawing = node;
        break;
      }
      default:
        return;
    }
    this.drawing?.getLayer()?.batchDraw();
  }

  /** 波形线点生成(flashot lineShape=wavy 的等价实现) */
  private wavyPoints(x0: number, y0: number, x1: number, y1: number, strokeWidth: number): number[] {
    const dx = x1 - x0, dy = y1 - y0;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len, ny = dx / len;
    const seg = Math.max(10, strokeWidth * 3);
    const n = Math.max(4, Math.round(len / seg) * 2);
    const amp = Math.max(2, strokeWidth);
    const pts: number[] = [x0, y0];
    for (let i = 1; i < n; i++) {
      const t = i / n;
      const off = Math.sin(t * (len / seg) * Math.PI) * amp;
      pts.push(x0 + dx * t + nx * off, y0 + dy * t + ny * off);
    }
    pts.push(x1, y1);
    return pts;
  }

  private onMove(e?: Konva.KonvaEventObject<MouseEvent | TouchEvent>) {
    // 整笔擦除:拖动时连续命中
    if (this.eraserTrail) {
      const p = this.stage.getPointerPosition();
      if (p) this.eraseAlongTrail(p.x, p.y);
      return;
    }
    if (!this.drawing) return;
    const pos = this.stage.getPointerPosition();
    if (!pos) return;
    const shiftKey = e?.evt instanceof MouseEvent ? e.evt.shiftKey : false;
    const s = this.drawStart;
    if (this.clickTarget && Math.hypot(pos.x - s.x, pos.y - s.y) >= 3) this.clickTarget = null;
    const node = this.drawing;

    if (node instanceof Konva.Group && node.getAttr("__magnifierStart")) {
      // 放大镜:半径=拖动距离,内容为中心 2x 放大
      const st = node.getAttr("__magnifierStart") as { x: number; y: number };
      const clipRadius = node.getAttr("__clipRadius") as { r: number };
      const r = Math.max(12, Math.hypot(pos.x - st.x, pos.y - st.y) / 2);
      const zoom = 2;
      const srcW = (r * 2) / zoom;
      node.position({ x: pos.x, y: pos.y });
      const clip = node.getChildren()[0] as Konva.Group;
      const ring = node.getChildren()[1] as Konva.Circle;
      const img = clip.getChildren()[0] as Konva.Image;
      img.crop({
        x: (pos.x - srcW / 2) * this.scale,
        y: (pos.y - srcW / 2) * this.scale,
        width: srcW * this.scale,
        height: srcW * this.scale,
      });
      img.width(r * 2);
      img.height(r * 2);
      img.x(-r); // Image 原点对齐圆心,否则只露出右下四分之一
      img.y(-r);
      clipRadius.r = r;
      ring.radius(r);
      this.effectsLayer.batchDraw();
      return;
    }

    if (node instanceof Konva.Group && node.getAttr("__nodeType") === "arrow") {
      const shaft = node.getChildren()[0] as Konva.Line;
      const head = node.getChildren()[1] as Konva.Line;
      node.setAttr("__arrowAnchor", { x0: s.x, y0: s.y, x1: pos.x, y1: pos.y });
      this.layoutArrow(shaft, head, s.x, s.y, pos.x, pos.y, this.config);
      this.layer.batchDraw();
      return;
    }

    if (node instanceof Konva.Group && this.tool === "spotlight") {
      // 双向支持:矩形聚光随拖动方向生长;圆形以距离为半径
      const shape = node.getChildren()[1];
      const dx = pos.x - s.x, dy = pos.y - s.y;
      if (this.config.spotlightShape === "circle") {
        if (shape instanceof Konva.Circle) shape.radius(Math.hypot(dx, dy));
      } else if (shape instanceof Konva.Rect) {
        shape.x(Math.min(0, dx));
        shape.y(Math.min(0, dy));
        shape.width(Math.abs(dx));
        shape.height(Math.abs(dy));
      }
      this.effectsLayer.batchDraw();
      return;
    }

    if (node instanceof Konva.Line) {
      const isStraight =
        node.globalCompositeOperation() !== "destination-out" &&
        (this.tool === "line" || (this.tool === "highlight" && this.config.highlightMode === "straight"));
      if (isStraight) {
        if (this.tool === "line") {
          node.points(this.linePoints(s.x, s.y, pos.x, pos.y));
        } else {
          node.points([s.x, s.y, pos.x, pos.y] as never);
        }
      } else {
        // 画笔/自由高亮/橡皮:逐点追加
        node.points([...(node.points() as number[]), pos.x, pos.y] as never);
      }
      this.layer.batchDraw();
      return;
    }
    if (node instanceof Konva.Rect) {
      if (this.tool === "text") {
        const x = Math.max(0, Math.min(this.width, pos.x));
        const y = Math.max(0, Math.min(this.height, pos.y));
        node.setAttrs({ x: Math.min(s.x, x), y: Math.min(s.y, y),
          width: Math.abs(x - s.x), height: Math.abs(y - s.y) });
        return;
      }
      node.x(Math.min(s.x, pos.x));
      node.y(Math.min(s.y, pos.y));
      node.width(Math.abs(pos.x - s.x));
      node.height(Math.abs(pos.y - s.y));
      if (this.tool === "blur") node.fillPatternOffset(node.position());
      node.getLayer()?.batchDraw();
      return;
    }
    if (node instanceof Konva.Ellipse) {
      if (shiftKey) {
        // Shift = 正圆:取较大半径
        const r = Math.max(Math.abs(pos.x - s.x), Math.abs(pos.y - s.y)) / 2;
        node.radiusX(r);
        node.radiusY(r);
        node.x(s.x + Math.sign(pos.x - s.x) * r);
        node.y(s.y + Math.sign(pos.y - s.y) * r);
      } else {
        node.radiusX(Math.abs(pos.x - s.x) / 2);
        node.radiusY(Math.abs(pos.y - s.y) / 2);
        node.x((s.x + pos.x) / 2);
        node.y((s.y + pos.y) / 2);
      }
      if (this.tool === "blur") node.fillPatternOffset(node.position());
      node.getLayer()?.batchDraw();
      return;
    }
  }

  private onUp() {
    if (this.eraserTrail) {
      this.eraserTrail.destroy();
      this.eraserTrail = null;
      if (this.erasedNodes.length) {
        this.recordHidden(this.erasedNodes);
        this.erasedNodes = [];
      }
      return;
    }
    if (!this.drawing) return;
    const node = this.drawing;
    this.drawing = null;
    if (this.clickTarget) {
      const target = this.clickTarget;
      this.clickTarget = null;
      node.destroy();
      this.setTool("select");
      this.selectShape(target);
      return;
    }
    if (this.tool === "text" && node instanceof Konva.Rect) {
      node.destroy();
      if (node.width() < 3 && node.height() < 3) return;
      const min = this.config.fontSize + 2 * BOX_PADDING;
      const width = Math.min(this.width, Math.max(min, node.width()));
      const height = Math.min(this.height, Math.max(min, node.height()));
      const text = new Konva.Text({
        x: Math.min(node.x(), this.width - width), y: Math.min(node.y(), this.height - height),
        width, height, padding: BOX_PADDING, wrap: "char", text: "", lineHeight: 1,
        fontSize: this.config.fontSize, fontStyle: "600", fill: this.config.color,
        fontFamily: resolveFontStack(this.config.fontFamily), __tool: "text", __textBox: true,
      });
      this.styleText(text);
      this.bindTextBox(text);
      this.layer.add(text);
      this.spawnTextInput(text, true);
      return;
    }
    if (node instanceof Konva.Rect && node.width() < 2 && node.height() < 2) {
      node.destroy();
      return;
    }
    if (node instanceof Konva.Ellipse && node.radiusX() < 2 && node.radiusY() < 2) {
      node.destroy();
      return;
    }
    if (node instanceof Konva.Group && node.getAttr("__magnifierStart") && node.getChildren()[1] instanceof Konva.Circle) {
      const ring = node.getChildren()[1] as Konva.Circle;
      if (ring.radius() < 8) {
        node.destroy();
        return;
      }
    }
    if (node instanceof Konva.Group && node.getAttr("__nodeType") === "arrow") {
      const shaft = node.getChildren()[0] as Konva.Line;
      const pts = shaft.points() as number[];
      if (Math.hypot(pts[2] - pts[0], pts[3] - pts[1]) < 4) {
        node.destroy();
        return;
      }
    }
    // 标记工具类型(序列化恢复用)
    (node as Konva.Node).setAttr("__tool", this.tool);
    if (this.tool === "highlight") {
      node.setAttrs({ __penWidth: this.config.strokeWidth, __highlightMode: this.config.highlightMode });
    }
    this.records.push({ node, kind: "add" });
    this.redoStack = [];
    this.onShapeEnd?.();
  }

  private bindTextBox(node: Konva.Text) {
    node.on("transform", () => {
      // Transformer 默认改变缩放比例。把比例折回框的宽高，让文字重新排版。
      const width = node.width() * node.scaleX();
      const height = node.height() * node.scaleY();
      node.setAttrs({ scaleX: 1, scaleY: 1, width, height });
      if (this.activeText === node) this.positionTextInput(node);
    });
  }

  private positionTextInput(node: Konva.Text) {
    const ta = this.textInput;
    if (!ta) return;
    // 输入框内缩，给画布上的边框和八个控制点留出鼠标命中区。
    const inset = 3;
    Object.assign(ta.style, {
      transform: `translate(${node.x()}px, ${node.y()}px) rotate(${node.rotation()}deg) translate(${inset}px, ${inset}px)`,
      width: `${node.width() - 2 * inset}px`, height: `${node.height() - 2 * inset}px`,
      padding: `${node.padding() - inset}px`,
    });
    this.checkTextOverflow();
  }

  private checkTextOverflow() {
    if (this.overflowFrame) return;
    this.overflowFrame = requestAnimationFrame(() => {
      this.overflowFrame = 0;
      const ta = this.textInput, node = this.activeText;
      if (!ta || !node || ta.scrollHeight <= ta.clientHeight) {
        this.overflowHint?.remove();
        this.overflowHint = null;
        return;
      }
      if (!this.overflowHint) {
        const hint = document.createElement("div");
        hint.setAttribute("role", "status");
        hint.textContent = "文字超出范围，拖大文本框以显示全部";
        Object.assign(hint.style, {
          position: "absolute", left: "0", top: "0", pointerEvents: "none", zIndex: "11",
          color: "#fff", background: "#30343b", borderRadius: "4px", padding: "3px 7px",
          font: "12px/18px system-ui", whiteSpace: "nowrap",
        });
        this.stage.container().appendChild(hint);
        this.overflowHint = hint;
      }
      const x = Math.max(0, Math.min(node.x(), this.width - 220));
      const y = node.y() >= 58 ? node.y() - 56 : Math.min(this.height - 24, node.y() + node.height() + 8);
      this.overflowHint.style.transform = `translate(${x}px, ${y}px)`;
    });
  }

  private removeTextInput() {
    cancelAnimationFrame(this.overflowFrame);
    this.overflowFrame = 0;
    this.overflowHint?.remove();
    this.overflowHint = null;
    const ta = this.textInput;
    this.textInput = null;
    ta?.remove();
  }

  private spawnTextInput(node: Konva.Text, isNew: boolean) {
    if (this.textInput) return;
    this.activeText = node;
    this.selectShape(node);
    node.draggable(false);
    node.opacity(0);
    const ta = document.createElement("textarea");
    this.textInput = ta;
    ta.dataset.annotationInput = "true";
    ta.setAttribute("aria-label", "标注文字");
    ta.value = node.text();
    ta.spellcheck = false;
    this.styleInput(ta, node);
    Object.assign(ta.style, {
      position: "absolute", left: "0", top: "0", zIndex: "10", transformOrigin: "0 0",
      boxSizing: "border-box", margin: "0", border: "none", outline: "none", resize: "none",
      whiteSpace: "pre-wrap", wordBreak: "break-all", lineBreak: "anywhere",
      overflowX: "hidden", overflowY: "auto", scrollbarWidth: "none", cursor: "text",
    });
    this.positionTextInput(node);
    this.stage.container().appendChild(ta);
    ta.addEventListener("input", () => this.checkTextOverflow());
    ta.addEventListener("mousedown", ev => ev.stopPropagation());
    const finish = (cancel: boolean) => {
      if (this.textInput !== ta) return;
      this.removeTextInput();
      node.opacity(1);
      if (cancel || !ta.value.trim()) {
        this.clearSelection();
        if (isNew) node.destroy();
        this.activeText = null;
      } else {
        const before = node.text();
        node.text(ta.value);
        node.draggable(true);
        if (isNew || before !== ta.value) {
          this.records.push(isNew ? { node, kind: "add" } : { node, kind: "editText", before, after: ta.value });
          this.redoStack = [];
          this.onShapeEnd?.();
        }
      }
      this.layer.batchDraw();
    };
    ta.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.isComposing) return;
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        finish(false);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        finish(true);
      }
    });
    ta.addEventListener("blur", () => finish(false));
    ta.focus({ preventScroll: true });
  }

  // ---- 撤销/重做：删除、整笔擦除和清空共用一次隐藏操作 ----

  private visibleShapes() {
    return this.records.flatMap(r => r.kind === "add" && r.node.visible() ? [r.node] : []);
  }

  clearShapes() {
    this.textInput?.blur();
    const nodes = this.visibleShapes();
    if (!nodes.length) return;
    this.clearSelection();
    nodes.forEach(node => node.hide());
    this.recordHidden(nodes);
  }

  private recordHidden(nodes: Konva.Node[]) {
    this.records.push({ kind: "hide", nodes });
    this.redoStack = [];
    this.onShapeEnd?.();
  }

  undo() {
    this.textInput?.blur();
    this.activeText = null;
    this.clearSelection();
    const rec = this.records.pop();
    if (!rec) return;
    if (rec.kind === "hide") rec.nodes.forEach(node => node.show());
    else if (rec.kind === "editText") rec.node.text(rec.before);
    else rec.node.hide();
    this.redoStack.push(rec);
    this.layer.batchDraw();
    this.effectsLayer.batchDraw();
    this.onShapeEnd?.();
  }

  redo() {
    this.textInput?.blur();
    const rec = this.redoStack.pop();
    if (!rec) return;
    this.activeText = null;
    this.clearSelection();
    if (rec.kind === "hide") rec.nodes.forEach(node => node.hide());
    else if (rec.kind === "editText") rec.node.text(rec.after);
    else rec.node.show();
    this.records.push(rec);
    this.layer.batchDraw();
    this.effectsLayer.batchDraw();
    this.onShapeEnd?.();
  }

  /** 导出标注层为透明 PNG dataURL(物理像素,隐藏节点自动排除) */
  toDataURL(outputScale = 1): string {
    // 导出时排除擦除指示圈
    const trailVisible = this.eraserTrail?.visible() ?? false;
    this.eraserTrail?.visible(false);
    this.transformer.hide();
    const url = this.stage.toDataURL({
      mimeType: "image/png",
      pixelRatio: outputScale,
      width: this.width,
      height: this.height,
    });
    this.eraserTrail?.visible(trailVisible);
    this.transformer.show();
    return url;
  }

  hasShapes(): boolean {
    // 只剩像素擦除轨迹时，贴图无需保存空白标注层。
    return this.records.some((r) => r.kind === "add" && r.node.visible() && r.node.getAttr("__tool") !== "eraser")
      || this.hasLoadedAnnotation();
  }

  // ---- 序列化(贴图再次编辑用) ----

  /// 导出当前所有绘制对象(可见的 add 记录),含 Konva 节点树与 attrs。
  /// 不含 transformer / 载入的背景标注图。
  serialize(): string {
    const nodes = this.visibleShapes().map(node => node.toObject());
    return JSON.stringify({ width: this.width, height: this.height, nodes });
  }

  /// 从 serialize 输出恢复对象(可继续选择/移动/删除/撤销)。
  restore(json: string): void {
    try {
      const data = JSON.parse(json) as { nodes?: unknown[] };
      if (!Array.isArray(data.nodes)) return;
      for (const raw of data.nodes) {
        // Konva.Node.create 需要完整节点 JSON;此处用 stage 临时创建后取出
        const tmp = Konva.Node.create(JSON.stringify(raw)) as Konva.Node;
        if (tmp instanceof Konva.Line && tmp.getAttr("__tool") === "line") {
          this.attachLineRenderer(tmp);
          const dash = tmp.dash();
          if (dash?.length === 2 && dash[0] <= 0.1) {
            tmp.dash([0, Math.max(1, tmp.strokeWidth()) * 2.2]);
            tmp.lineCap("round");
            const points = tmp.points();
            if (points.length === 4 && points[0] === points[2] && points[1] === points[3]) {
              tmp.points([points[0], points[1], points[0] + 0.01, points[1]]);
            }
          }
        }
        if (tmp instanceof Konva.Text) {
          this.attachTextBackground(tmp);
          if (tmp.getAttr("__textBox")) this.bindTextBox(tmp);
        }
        if (tmp instanceof Konva.Shape && tmp.getAttr("__tool") === "blur") {
          const intensity = tmp.getAttr("__blurIntensity") ?? 10;
          const pattern = tmp.getAttr("__blurMode") === "gaussian"
            ? this.blurPattern(intensity) : this.mosaicPattern(intensity);
          tmp.fillPatternImage(pattern as unknown as HTMLImageElement);
          tmp.fillPatternOffset(tmp.position());
          this.effectsLayer.add(tmp);
        } else this.layer.add(tmp as Konva.Shape);
        // 保持可选中/可删除语义
        tmp.draggable(false);
        this.records.push({ node: tmp, kind: "add" });
      }
      this.layer.batchDraw();
    } catch (e) {
      console.warn("标注恢复失败", e);
    }
  }

  canUndo(): boolean {
    return this.records.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  hasSelection(): boolean {
    return this.selected !== null;
  }

  destroy() {
    if (this.selection) this.onSelectionChange?.(null);
    this.removeTextInput();
    this.activeText = null;
    this.stage.destroy();
  }
}

export { DEFAULT_CONFIG as DEFAULT_ANNOTATION_CONFIG };
