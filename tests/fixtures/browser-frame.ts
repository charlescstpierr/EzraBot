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
