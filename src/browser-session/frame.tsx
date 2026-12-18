import { useLayoutEffect, useEffectEvent, useRef, useState, type MouseEvent } from "react";
import type { BrowserSessionFrameEvent as Frame } from "../../server/src/browser-session-protocol";

const CANVAS_MIN_BASE64 = 1024 * 1024;
const MAX_DECODES = 3;

const fromBase64 = (
  Uint8Array as typeof Uint8Array & { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> }
).fromBase64?.bind(Uint8Array);

const decodePng =
  fromBase64 && typeof createImageBitmap === "function"
    ? async (png: string) => createImageBitmap(new Blob([fromBase64(png)], { type: "image/png" }))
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
  if (mode === "image" && decodePng && frame.png.length >= CANVAS_MIN_BASE64) {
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
      src={`data:image/png;base64,${frame.png}`}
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
