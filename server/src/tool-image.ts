import { AttachmentRefusal, inspectAttachment, jpegSize, pngSize } from './attachments.js';

export type ToolImageType = 'image/jpeg' | 'image/png';

/** The largest side the Anthropic API accepts. Past it the whole request fails, so the image is refused here. */
export const MAX_TOOL_IMAGE_SIDE = 8000;

/**
 * True when `id` is one of `models`, also under the dated name a provider announces (`gpt-5.1-2026-11-13`) or its `-latest` alias.
 * Any other name is a model we do not know: it counts as blind.
 */
export const sighted = (models: Iterable<string>, id: string): boolean =>
  new Set(models).has(id.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8}|latest)$/, ''));

/**
 * An image a tool shows to the model of its turn. `read` is the only way to make one: a whole JPEG or PNG, under the 4 MiB of
 * an attached image. A 4K JPEG at quality 70 covered with small text measured 3.7 MiB. In base64 that cap stays under the
 * limits of the engines: 10 MB per image for the Anthropic API, 16 MiB per MCP answer for Claude Code.
 * Its bytes are private, so a log or a `JSON.stringify` of a reply shows the media type and never the image.
 */
export class ToolImage {
  readonly #data: string;

  private constructor(readonly mediaType: ToolImageType, bytes: Buffer) {
    this.#data = bytes.toString('base64');
  }

  /** The bytes in base64, as every provider takes them. */
  get data(): string {
    return this.#data;
  }

  static read(bytes: Buffer, mediaType: ToolImageType): { ok: true; image: ToolImage } | { ok: false; reason: string } {
    try {
      inspectAttachment(bytes, mediaType);
    } catch (error) {
      if (!(error instanceof AttachmentRefusal)) throw error;
      return { ok: false, reason: `Image de l’outil refusée : ${error.message}` };
    }
    const { width, height } = mediaType === 'image/png' ? pngSize(bytes) : jpegSize(bytes);
    if (Math.max(width, height) > MAX_TOOL_IMAGE_SIDE) {
      return { ok: false, reason: `Image de l’outil refusée : elle mesure ${width} × ${height} pixels, au plus ${MAX_TOOL_IMAGE_SIDE} par côté.` };
    }
    return { ok: true, image: new ToolImage(mediaType, bytes) };
  }
}
