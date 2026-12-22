const maxBytes = 24 * 1024 * 1024;

async function readImage(url: string) {
  if (!/^https?:\/\//i.test(url) && !/^data:image\//i.test(url)) throw new Error("请拖入图片");
  const response = await fetch(url, {
    credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(12000),
  }).catch(() => { throw new Error("无法读取原图，请在浏览器中复制图片后替换贴图"); });
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok || !response.body || !type.startsWith("image/")) throw new Error("链接未返回图片");
  const reader = response.body.getReader();
  const parts: ArrayBuffer[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel();
      throw new Error("图片不能超过 24 MB");
    }
    parts.push(value.slice().buffer);
  }
  return new Blob(parts, { type });
}

export async function pinDropData(transfer: DataTransfer) {
  const file = Array.from(transfer.files).find(f => f.type.startsWith("image/"));
  // template 内的拖入内容不会挂载到页面，也不会加载其他资源。
  const template = document.createElement("template");
  template.innerHTML = transfer.getData("text/html");
  const source = template.content.querySelector("img")?.getAttribute("src");
  const uri = transfer.getData("text/uri-list").split(/\r?\n/).find(line => line && !line.startsWith("#"));
  const blob = file ?? await readImage(source || uri || "");
  if (blob.size > maxBytes) throw new Error("图片不能超过 24 MB");
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });
}
