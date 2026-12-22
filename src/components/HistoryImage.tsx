import { cloneElement, useEffect, useRef, useState, type ReactElement } from "react";
import { Button, Image, Spin } from "antd";
import { historyImagePath, historyThumbnail, imageSrc } from "../ipc/history";

// PreviewGroup can change images via the arrow keys without a click on the next thumbnail.
export function renderHistoryPreview(node: ReactElement, { image }: { image: { url: string } }) {
  const match = /^#history-image-(\d+)$/.exec(image.url);
  return match ? <Original key={image.url} id={Number(match[1])} node={node} /> : node;
}

function Original({ id, node }: { id: number; node: ReactElement }) {
  const [src, setSrc] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const request = useRef<Promise<string> | null>(null);
  useEffect(() => {
    let active = true;
    request.current ??= historyImagePath(id);
    void request.current.then(path => {
      if (active) setSrc(imageSrc(path));
    }).catch(() => { if (active) setSrc(""); });
    return () => { active = false; };
  }, [id, attempt]);
  if (src === null) return <Spin />;
  if (!src) return <Button onClick={e => {
    e.stopPropagation();
    request.current = null;
    setSrc(null);
    setAttempt(n => n + 1);
  }}>重试加载原图</Button>;
  return cloneElement(node as ReactElement<{ src: string }>, { src });
}

type Props = {
  item: { id: number; imagePath: string | null };
  chat?: boolean;
  onLoad?: () => void;
};

export function HistoryImage({ item: { id, imagePath }, chat, onLoad }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const node = container.current;
    if (!node) return;
    let active = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting || !active) return;
      observer.disconnect();
      void historyThumbnail(id).then(path => {
        if (active) setThumbnail(path.startsWith("data:image/png;base64,") ? path : imageSrc(path));
      }).catch(() => { if (active) setThumbnail(""); });
    }, { root: node.closest(".scroll-area"), rootMargin: "160px" });
    observer.observe(node);
    return () => { active = false; observer.disconnect(); };
  }, [id, attempt]);
  return <div
    ref={container}
    style={{
      display: "flex", alignItems: "center", justifyContent: "center",
      // Keep the virtual list's estimated row height stable while loading.
      height: chat ? undefined : 120, minHeight: chat ? 36 : 120, overflow: "hidden",
    }}
    onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}
  >
    {thumbnail ? <Image
      src={thumbnail} alt={chat ? "互传图片" : "剪贴板图片"} onLoad={onLoad}
      width={chat ? undefined : "100%"}
      style={{ display: "block", maxWidth: "100%", maxHeight: chat ? 220 : 120, borderRadius: chat ? 8 : 6, objectFit: "contain" }}
      preview={{
        src: imagePath ? imageSrc(imagePath) : `#history-image-${id}`,
        imageRender: renderHistoryPreview,
        mask: <span style={{ fontSize: 11 }}>点击预览</span>,
      }}
    /> : thumbnail === "" ? <Button size="small" onClick={() => {
      setThumbnail(null);
      setAttempt(n => n + 1);
    }}>重试加载图片</Button> : <span style={{ color: "var(--ant-color-text-tertiary, #999)", fontSize: 12 }}>图片缩略图</span>}
  </div>;
}
