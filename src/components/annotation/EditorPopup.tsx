import { useRef, useState, type ComponentRef, type CSSProperties } from "react";
import { Popover, Tooltip, type PopoverProps, type TooltipProps } from "antd";
import { placeSizePanel, SCREENSHOT_LAYOUT } from "../../utils/screenshotLayout";

// 浮层挂在 body，只有展开和重新对齐时才测量实际大小。贴图工具在独立窗口，
// 由原生层避让图片，不在这里套用截图坐标。
function usePopupPosition(placement: PopoverProps["placement"]) {
  const ref = useRef<ComponentRef<typeof Tooltip>>(null);
  const [position, setPosition] = useState<CSSProperties>();
  function onPopupAlign(popup: HTMLElement) {
    const trigger = ref.current?.nativeElement;
    const selection = document.querySelector('[data-screenshot-part="selection-border"]');
    if (!selection || !trigger) return;
    const anchor = trigger.getBoundingClientRect();
    const width = popup.offsetWidth;
    const height = popup.offsetHeight;
    const gap = SCREENSHOT_LAYOUT.gap;
    const preferred = {
      x: placement === "right" ? anchor.right + gap : placement === "left" ? anchor.left - width - gap
        : anchor.left + (anchor.width - width) / 2,
      y: placement === "bottom" ? anchor.bottom + gap : placement === "top" ? anchor.top - height - gap
        : anchor.top + (anchor.height - height) / 2,
    };
    const controls = Array.from(document.querySelectorAll(
      '[data-screenshot-part="annotation-toolbar-row"], [data-screenshot-part="annotation-property-panel"], ' +
      '[data-screenshot-part="action-bar"], .selection-size-badge, .selection-size-card, .selection-color-tip',
    ), node => node.getBoundingClientRect());
    const { x, y } = placeSizePanel(
      { width: innerWidth, height: innerHeight }, { width, height },
      selection.getBoundingClientRect(), controls, anchor, preferred,
    );
    setPosition(prev => prev?.left === x && prev.top === y ? prev
      : { position: "fixed", left: x, top: y, right: "auto", bottom: "auto" });
  }
  return { ref, position, onPopupAlign };
}

export function EditorPopover({ hint, ...props }: PopoverProps & { hint?: string }) {
  const { ref, position, onPopupAlign } = usePopupPosition(props.placement);
  const panel = <Popover {...props} ref={ref} arrow={false} onPopupAlign={onPopupAlign}
    styles={{ ...props.styles, root: { ...props.styles?.root, ...position } }} />;
  if (!hint) return panel;
  return <EditorTooltip title={props.open ? null : hint} placement={props.placement}
    mouseEnterDelay={0.3} mouseLeaveDelay={0} styles={{ root: { pointerEvents: "none" } }}>
    <span style={{ display: "inline-flex", flexShrink: 0 }}>{panel}</span>
  </EditorTooltip>;
}

export function EditorTooltip(props: TooltipProps) {
  const { ref, position, onPopupAlign } = usePopupPosition(props.placement);
  return <Tooltip {...props} ref={ref} arrow={false} onPopupAlign={onPopupAlign}
    styles={{ ...props.styles, root: { ...props.styles?.root, ...position } }} />;
}
