export async function readBarcode(canvas: HTMLCanvasElement, signal: AbortSignal): Promise<string> {
  const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
  const worker = new Worker(new URL("./readBarcode.worker.ts", import.meta.url), { type: "module" });
  const timeout = AbortSignal.timeout(12000);
  try {
    return await new Promise<string>((resolve, reject) => {
      signal.onabort = () => reject(new Error("已取消识别"));
      timeout.onabort = () => reject(new Error("识别超时，请缩小选区"));
      worker.onmessage = ({ data }) => data ? resolve(data) : reject(new Error("未找到可识别的码，请框住完整图案并保留四周空白"));
      worker.onerror = () => reject(new Error("无法加载本地识码组件"));
      worker.postMessage(pixels, [pixels.data.buffer]);
    });
  } finally {
    signal.onabort = timeout.onabort = null;
    worker.terminate();
  }
}
