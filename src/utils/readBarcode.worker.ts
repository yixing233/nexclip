import { BinaryBitmap, DecodeHintType, HybridBinarizer, MultiFormatReader, RGBLuminanceSource } from "@zxing/library";

// 在单独的线程内解码，避免大选区阻塞截图工具。
self.onmessage = ({ data: { data, width, height } }: MessageEvent<ImageData>) => {
  const pixels = new Uint8ClampedArray(width * height);
  for (let i = 0; i < pixels.length; i++) {
    const j = i * 4;
    pixels[i] = (data[j] + 2 * data[j + 1] + data[j + 2]) >> 2;
  }
  const reader = new MultiFormatReader();
  reader.setHints(new Map([[DecodeHintType.TRY_HARDER, true]]));
  const source = new RGBLuminanceSource(pixels, width, height);
  for (const image of [source, source.invert()]) {
    try {
      const result = reader.decodeWithState(new BinaryBitmap(new HybridBinarizer(image)));
      self.postMessage(result.getText());
      return;
    } catch { reader.reset(); }
  }
  self.postMessage(null);
};
