/// 默认(跟随系统,Windows 显示 Segoe UI)
export const SYSTEM_FONT_VALUE = "system-ui";
/// 兼容 flashot 旧手写字体 ID(统一映射到系统字体)
const LEGACY_HANDWRITING = new Set(["handwriting", "Excalifont", "Xiaolai SC", "LXGW WenKai Screen"]);

/// CSS 字体栈:generic 原样;具名字体 → `"FONT", sans-serif`
export function resolveFontStack(fontFamily: string): string {
  if (!fontFamily || fontFamily === SYSTEM_FONT_VALUE || LEGACY_HANDWRITING.has(fontFamily)) {
    return "system-ui";
  }
  const generic = ["sans-serif", "serif", "monospace", "cursive", "fantasy"];
  if (generic.includes(fontFamily)) return fontFamily;
  return `"${fontFamily}", sans-serif`;
}

// 三种标注工具共用固定顺序，打开文字工具时无需请求本机字体访问权限。
export const FONT_OPTIONS = [
  { v: SYSTEM_FONT_VALUE, label: "系统默认" },
  { v: "Microsoft YaHei", label: "微软雅黑" },
  { v: "SimSun", label: "宋体" },
  { v: "SimHei", label: "黑体" },
  { v: "KaiTi", label: "楷体" },
  { v: "FangSong", label: "仿宋" },
  { v: "Arial", label: "Arial" },
  { v: "Consolas", label: "Consolas" },
];
