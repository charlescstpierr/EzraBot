import { useLayoutEffect, useEffectEvent, useMemo, useRef, useState, type MouseEvent } from "react";
import type { StreamFrame as Frame } from "./stream";

const CANVAS_MIN_BYTES = 768 * 1024;
const MAX_DECODES = 3;
const CHUNK = 0x8000;

const fromBase64 = (
  Uint8Array as typeof Uint8Array & { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> }
).fromBase64?.bind(Uint8Array);

function toBase64(png: Frame["png"]) {
  if (typeof png === "string") return png;
  const native = (png as Uint8Array & { toBase64?: () => string }).toBase64;
  if (native) return native.call(png);
  let text = "";
  for (let at = 0; at < png.length; at += CHUNK) text += String.fromCharCode(...png.subarray(at, at + CHUNK));
  return btoa(text);
}

async function decodeNative(data: Uint8Array<ArrayBuffer>) {
  const decoder = new ImageDecoder({ type: "image/png", data, preferAnimation: false });
  try {
    const { image } = await decoder.decode();
    try {
      return await createImageBitmap(image);
    } finally {
      image.close();
    }
  } finally {
    decoder.close();
  }
}

const decodePng =
  typeof createImageBitmap === "function"
    ? async (png: Frame["png"]) => {
        const bytes = typeof png === "string" ? fromBase64?.(png) : png;
        if (!bytes) throw new Error("Uint8Array.fromBase64 manque.");
        const native =
          bytes.length >= CANVAS_MIN_BYTES && typeof ImageDecoder === "function"
            ? await decodeNative(bytes).catch(() => null)
            : null;
        return native ?? createImageBitmap(new Blob([bytes], { type: "image/png" }));
      }
    : null;

type Props = {
  frame: Frame;
  sessionId: string;
  onReadyChange?: (ready: boolean) => void;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
};

export function SessionFrame(props: Props) {
  return <Picture key={props.sessionId} {...props} />;
}

function Picture({ frame, sessionId, onReadyChange, onClick }: Props) {
  const [mode, setMode] = useState<"image" | "bitmap" | "fallback">("image");
  const reset = useEffectEvent(() => onReadyChange?.(false));
  useLayoutEffect(() => reset(), [mode]);
  const ready = () => onReadyChange?.(true);
  const { png } = frame;
  const size = typeof png === "string" ? png.length * 0.75 : png.length;
  const decodable = decodePng !== null && (typeof png !== "string" || fromBase64 !== undefined);
  const toBitmap = mode === "image" && decodable && size >= CANVAS_MIN_BYTES;
  const image = mode !== "bitmap" && !toBitmap;
  const src = useMemo(() => (image ? `data:image/png;base64,${toBase64(png)}` : ""), [image, png]);
  if (toBitmap) {
    setMode("bitmap");
    return null;
  }
  const label = `Écran de la session ${sessionId}, trame ${frame.frameSeq}`;
  if (mode === "bitmap")
    return (
      <Bitmap frame={frame} label={label} onPaint={ready} onFail={() => setMode("fallback")} onClick={onClick} />
    );
  return (
    <img
      src={src}
      width={frame.width}
      height={frame.height}
      alt={label}
      draggable={false}
      onLoad={ready}
      onClick={onClick}
    />
  );
}

function Bitmap({
  frame,
  label,
  onPaint,
  onFail,
  onClick,
}: {
  frame: Frame;
  label: string;
  onPaint?: () => void;
  onFail: () => void;
  onClick?: (event: MouseEvent<HTMLElement>) => void;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const show = useRef<((frame: Frame) => void) | null>(null);
  const painted = useEffectEvent(() => onPaint?.());
  const failed = useEffectEvent(onFail);
  useLayoutEffect(() => {
    const context = canvas.current?.getContext("bitmaprenderer");
    const decode = decodePng;
    if (!context || !decode) return failed();
    let next: Frame | null = null;
    let tail = Promise.resolve();
    let running = 0;
    let gone = false;
    const stop = () => {
      gone = true;
      failed();
    };
    const run = (input: Frame) => {
      if (gone) return;
      if (running >= MAX_DECODES) {
        next = input;
        return;
      }
      running++;
      const loaded = decode(input.png).catch(() => null);
      tail = tail.then(async () => {
        const bitmap = await loaded;
        running--;
        if (gone) return bitmap?.close();
        if (!bitmap) return stop();
        try {
          context.transferFromImageBitmap(bitmap);
        } catch {
          bitmap.close();
          return stop();
        }
        painted();
        if (next) {
          const frame = next;
          next = null;
          run(frame);
        }
      });
    };
    show.current = run;
    return () => {
      gone = true;
      next = null;
      show.current = null;
      context.transferFromImageBitmap(null);
    };
  }, []);
  useLayoutEffect(() => show.current?.(frame), [frame]);
  return (
    <canvas ref={canvas} width={frame.width} height={frame.height} role="img" aria-label={label} onClick={onClick} />
  );
}
