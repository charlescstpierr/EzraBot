import type { Page } from "@playwright/test";

export function largePng(color: string): string {
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 800;
  const context = canvas.getContext("2d")!;
  context.fillStyle = color;
  context.fillRect(0, 0, canvas.width, canvas.height);
  const noise = context.createImageData(512, 576);
  let seed = 330;
  for (let i = 0; i < noise.data.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    noise.data[i] = i % 4 === 3 ? 255 : seed >>> 24;
  }
  context.putImageData(noise, 0, 0);
  return canvas.toDataURL("image/png").split(",")[1]!;
}

export function binaryEvent(event: string, data: object & { png?: string }): Uint8Array<ArrayBuffer> {
  const { png, ...meta } = data;
  const bytes = event === "frame" && png !== undefined ? Uint8Array.from(atob(png), (char) => char.charCodeAt(0)) : null;
  const header = new TextEncoder().encode(
    JSON.stringify(bytes ? { event, data: meta, length: bytes.length } : { event, data }),
  );
  const out = new Uint8Array(4 + header.length + (bytes?.length ?? 0));
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, 4);
  if (bytes) out.set(bytes, 4 + header.length);
  return out;
}

export function patchEvent(frameSeq: number, fromBase64: string, toBase64: string): Uint8Array<ArrayBuffer> {
  const decode = (png: string) => Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
  const base = decode(fromBase64);
  const next = decode(toBase64);
  let start = 0;
  while (start < next.length && base[start] === next[start]) start++;
  const ranges = start < next.length ? [[start, next.length - start]] : [];
  const data = { frameSeq, width: 1280, height: 800, capturedAt: 0 };
  const header = new TextEncoder().encode(
    JSON.stringify({ event: "patch", data, base: frameSeq - 1, size: next.length, ranges, length: next.length - start }),
  );
  const out = new Uint8Array(4 + header.length + next.length - start);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, 4);
  out.set(next.subarray(start), 4 + header.length);
  return out;
}

export type DecodeFailure = "none" | "missing" | "decode" | "bitmap";
export type DecodeLog = {
  blobs: number;
  closedEarly: number;
  decoders: { type: string; preferAnimation?: boolean; transfer: number; bytes: number; closed: boolean; images: number; open: number }[];
};

export function watchDecodes(fail: DecodeFailure = "none") {
  const decoders: { init: ImageDecoderInit; closed: boolean; images: VideoFrame[] }[] = [];
  const pending = new Set<VideoFrame>();
  const closed = new Set<VideoFrame>();
  let blobs = 0;
  let closedEarly = 0;
  const decode = window.createImageBitmap.bind(window);
  window.createImageBitmap = (async (source: ImageBitmapSource) => {
    if (source instanceof Blob) blobs++;
    if (!(source instanceof VideoFrame)) return decode(source);
    pending.add(source);
    try {
      if (fail === "bitmap") throw new DOMException("Image refusée.", "InvalidStateError");
      return await decode(source);
    } finally {
      pending.delete(source);
    }
  }) as typeof window.createImageBitmap;
  const closeImage = VideoFrame.prototype.close;
  VideoFrame.prototype.close = function (this: VideoFrame) {
    if (pending.has(this)) closedEarly++;
    closed.add(this);
    closeImage.call(this);
  };
  const log = (): DecodeLog => ({
    blobs,
    closedEarly,
    decoders: decoders.map(({ init, closed: done, images }) => ({
      type: init.type,
      preferAnimation: init.preferAnimation,
      transfer: init.transfer?.length ?? 0,
      bytes: (init.data as Uint8Array).byteLength,
      closed: done,
      images: images.length,
      open: images.filter((image) => !closed.has(image)).length,
    })),
  });
  Object.assign(window, { __decodes: log });
  if (fail === "missing") {
    delete (window as { ImageDecoder?: unknown }).ImageDecoder;
    return;
  }
  const Native = window.ImageDecoder;
  const entries = new WeakMap<ImageDecoder, (typeof decoders)[number]>();
  window.ImageDecoder = class extends Native {
    constructor(init: ImageDecoderInit) {
      super(init);
      const entry = { init, closed: false, images: [] };
      entries.set(this, entry);
      decoders.push(entry);
    }
    override close() {
      entries.get(this)!.closed = true;
      super.close();
    }
    override async decode(options?: ImageDecodeOptions) {
      if (fail === "decode") throw new DOMException("Image illisible.", "EncodingError");
      const result = await super.decode(options);
      entries.get(this)!.images.push(result.image);
      return result;
    }
  };
}

export const readDecodes = (page: Page) =>
  page.evaluate(() => (window as unknown as { __decodes(): DecodeLog }).__decodes());
