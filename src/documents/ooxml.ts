/**
 * Office Open XML exports built in the browser, without dependencies:
 * a STORE-only ZIP writer, an XLSX workbook for table artifacts and a PPTX deck for Markdown documents.
 */

export const XLSX_MIME =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const PPTX_MIME =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export type ZipEntry = { name: string; data: Uint8Array };

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** IEEE 802.3 CRC-32, as ZIP stores it. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const utf8 = new TextEncoder();
// 1980-01-01 00:00 in MS-DOS format: a fixed date keeps the output identical for identical input.
const DOS_TIME = 0;
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const UTF8_FLAG = 0x0800;

/** An uncompressed (method 0) ZIP archive with UTF-8 names. No ZIP64: each export stays far below 4 GiB. */
export function buildZip(entries: ZipEntry[]): Uint8Array<ArrayBuffer> {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = utf8.encode(entry.name);
    const crc = crc32(entry.data);
    const size = entry.data.length;
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, UTF8_FLAG, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, DOS_TIME, true);
    lv.setUint16(12, DOS_DATE, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, UTF8_FLAG, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, DOS_TIME, true);
    cv.setUint16(14, DOS_DATE, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);
    locals.push(local, entry.data);
    centrals.push(central);
    offset += local.length + size;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + end.length);
  let at = 0;
  for (const part of [...locals, ...centrals, end]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

// Characters XML 1.0 forbids, plus lone surrogates, which TextEncoder would otherwise turn into U+FFFD.
const ILLEGAL_XML =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** Text safe inside an XML element or a quoted attribute. */
export function xmlText(value: string): string {
  return value
    .replace(ILLEGAL_XML, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const part = (name: string, xml: string): ZipEntry => ({
  name,
  data: utf8.encode(XML_HEAD + xml),
});

const NS_REL = "http://schemas.openxmlformats.org/package/2006/relationships";
const NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types";
const NS_R =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const NS_S = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL = `${NS_R}/`;

const relationships = (
  items: Array<[id: string, type: string, target: string]>,
) =>
  `<Relationships xmlns="${NS_REL}">${items
    .map(
      ([id, type, target]) =>
        `<Relationship Id="${id}" Type="${REL}${type}" Target="${target}"/>`,
    )
    .join("")}</Relationships>`;

const contentTypes = (overrides: Array<[path: string, type: string]>) =>
  `<Types xmlns="${NS_CT}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${overrides
    .map(
      ([path, type]) =>
        `<Override PartName="${path}" ContentType="application/vnd.openxmlformats-officedocument.${type}"/>`,
    )
    .join("")}</Types>`;

const rootRels = (target: string) =>
  relationships([["rId1", "officeDocument", target]]);

/* ------------------------------------------------------------------ XLSX */

/** Excel column letters: 0 is `A`, 25 is `Z`, 26 is `AA`. */
export function columnRef(index: number): string {
  let n = Math.trunc(index) + 1;
  let ref = "";
  while (n > 0) {
    const rest = (n - 1) % 26;
    ref = String.fromCharCode(65 + rest) + ref;
    n = Math.floor((n - 1) / 26);
  }
  return ref;
}

/** Excel refuses `: \ / ? * [ ]`, more than 31 characters and an apostrophe at either end. */
export function sanitizeSheetName(name: string): string {
  const clean = Array.from(
    name
      .replace(ILLEGAL_XML, "")
      .replace(/[:\\/?*[\]]/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  )
    .slice(0, 31)
    .join("")
    .replace(/^'+|'+$/g, "")
    .trim();
  return clean || "Feuille1";
}

// Up to 15 significant digits, no leading zero: `01234` stays text, as a postal code should.
const PLAIN_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
/** A cell value Excel stores as a number. Longer digit runs stay text so no digit is rounded away. */
export function numericCell(value: string): number | null {
  if (!PLAIN_NUMBER.test(value)) return null;
  if (value.replace(/^-/, "").replace(".", "").replace(/^0+/, "").length > 15)
    return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

/** Text a spreadsheet could read as a formula (`=`, `+`, `-`, `@`, tab or carriage return first). */
export const looksLikeFormula = (value: string) => /^[=+\-@\t\r]/.test(value);

const MAX_CELL_TEXT = 32_767;
// Styles: 0 default, 1 bold header shown as text, 2 text with a quote prefix so Excel never evaluates it.
const HEADER_STYLE = 1;
const LITERAL_STYLE = 2;
const XLSX_STYLES = `<styleSheet xmlns="${NS_S}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font><font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" quotePrefix="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" quotePrefix="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

function textCell(ref: string, value: string, style: number): string {
  const text = xmlText(value.slice(0, MAX_CELL_TEXT));
  const s = style ? ` s="${style}"` : "";
  return `<c r="${ref}"${s} t="inlineStr"><is><t xml:space="preserve">${text}</t></is></c>`;
}

function xlsxCell(ref: string, value: string): string {
  if (value === "") return "";
  const number = numericCell(value);
  if (number !== null) return `<c r="${ref}"><v>${number}</v></c>`;
  return textCell(ref, value, looksLikeFormula(value) ? LITERAL_STYLE : 0);
}

/** One worksheet: a bold, frozen header row, then the rows. Text never becomes a formula. */
export function buildXlsx({
  sheetName,
  headers,
  rows,
}: {
  sheetName: string;
  headers: string[];
  rows: string[][];
}): Uint8Array<ArrayBuffer> {
  const width = Math.max(headers.length, ...rows.map((row) => row.length), 1);
  const widths = Array.from({ length: width }, (_, column) =>
    Math.min(
      60,
      Math.max(
        8,
        ...[headers, ...rows].map((row) => (row[column] ?? "").length + 2),
      ),
    ),
  );
  const cols = widths
    .map(
      (w, i) =>
        `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`,
    )
    .join("");
  const header = `<row r="1">${headers
    .map((value, column) =>
      textCell(`${columnRef(column)}1`, value, HEADER_STYLE),
    )
    .join("")}</row>`;
  const body = rows
    .map(
      (row, line) =>
        `<row r="${line + 2}">${row
          .map((value, column) =>
            xlsxCell(`${columnRef(column)}${line + 2}`, value),
          )
          .join("")}</row>`,
    )
    .join("");
  const sheet = `<worksheet xmlns="${NS_S}" xmlns:r="${NS_R}"><dimension ref="A1:${columnRef(width - 1)}${rows.length + 1}"/><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>${cols}</cols><sheetData>${header}${body}</sheetData></worksheet>`;
  return buildZip([
    part(
      "[Content_Types].xml",
      contentTypes([
        ["/xl/workbook.xml", "spreadsheetml.sheet.main+xml"],
        ["/xl/worksheets/sheet1.xml", "spreadsheetml.worksheet+xml"],
        ["/xl/styles.xml", "spreadsheetml.styles+xml"],
      ]),
    ),
    part("_rels/.rels", rootRels("xl/workbook.xml")),
    part(
      "xl/workbook.xml",
      `<workbook xmlns="${NS_S}" xmlns:r="${NS_R}"><sheets><sheet name="${xmlText(sanitizeSheetName(sheetName))}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    ),
    part(
      "xl/_rels/workbook.xml.rels",
      relationships([
        ["rId1", "worksheet", "worksheets/sheet1.xml"],
        ["rId2", "styles", "styles.xml"],
      ]),
    ),
    part("xl/styles.xml", XLSX_STYLES),
    part("xl/worksheets/sheet1.xml", sheet),
  ]);
}

/* ------------------------------------------------------------------ PPTX */

export type SlideLine = {
  text: string;
  kind: "bullet" | "text" | "heading";
  level: number;
};
export type Slide = { title: string; lines: SlideLine[] };

export const MAX_SLIDES = 50;
export const MAX_LINES_PER_SLIDE = 10;
const MAX_LINE_CHARS = 300;
const MAX_TITLE_CHARS = 120;

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;

/**
 * Markdown inline syntax to plain text: links keep their label, images their alt text.
 * Raw tags stay as written because the app renders Markdown with HTML turned off.
 */
export function stripInline(text: string): string {
  const escaped: string[] = [];
  return text
    .replace(
      /\\([\\`*_{}[\]()#+\-.!>|~<])/g,
      (_, char: string) => `\uE000${escaped.push(char) - 1}\uE001`,
    )
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`+([^`]+?)`+/g, "$1")
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
    .replace(/(^|[^\w*])\*(?=\S)([^*]*?\S)\*(?![\w*])/g, "$1$2")
    .replace(/(^|[^\w])_(?=\S)([^_]*?\S)_(?!\w)/g, "$1$2")
    .replace(
      /\uE000(\d+)\uE001/g,
      (_, index: string) => escaped[Number(index)] ?? "",
    )
    .replace(/\s+/g, " ")
    .trim();
}

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const RULE = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ATX = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/;
const LIST = /^([ \t]*)(?:[-*+]|(\d{1,9})[.)])[ \t]+(.*)$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/;

type Block =
  | { type: "heading"; level: number; text: string }
  | { type: "rule" }
  | { type: "line"; line: SlideLine };

function blocks(markdown: string): Block[] {
  const lines = markdown.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let fence: string | null = null;
  let markup = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const opener = FENCE.exec(raw);
    if (fence !== null) {
      if (
        opener &&
        opener[1]!.startsWith(fence[0]!) &&
        opener[1]!.length >= fence.length
      )
        fence = null;
      else if (raw.trim() && !markup)
        out.push({
          type: "line",
          line: { text: raw.trimEnd(), kind: "text", level: 0 },
        });
      continue;
    }
    if (opener) {
      fence = opener[1]!;
      // Raw HTML or SVG markup reads as noise on a slide: the deck names the artifact instead.
      const language = /^(html?|svg)\b/i.exec(
        raw.slice(raw.indexOf(fence) + fence.length).trim(),
      );
      markup = language !== null;
      if (language)
        out.push({
          type: "line",
          line: {
            text: `Aperçu ${language[1]!.toUpperCase()} disponible dans le document`,
            kind: "text",
            level: 0,
          },
        });
      continue;
    }
    if (!raw.trim()) continue;
    const next = lines[i + 1] ?? "";
    const atx = ATX.exec(raw);
    if (atx)
      out.push({ type: "heading", level: atx[1]!.length, text: atx[2]! });
    else if (RULE.test(raw)) out.push({ type: "rule" });
    // A paragraph line above `===` or `---` is a heading (CommonMark setext); the underline is consumed with it.
    else if (SETEXT.test(next) && !LIST.test(raw) && !RULE.test(raw)) {
      out.push({
        type: "heading",
        level: next.trim().startsWith("=") ? 1 : 2,
        text: raw,
      });
      i++;
    } else if (TABLE_DIVIDER.test(raw) && raw.includes("-")) {
      // A table's divider row carries no content.
    } else {
      const list = LIST.exec(raw);
      if (list) {
        const indent = list[1]!.replace(/\t/g, "  ").length;
        out.push({
          type: "line",
          line: {
            text: list[2] ? `${list[2]}. ${list[3]}` : list[3]!,
            kind: list[2] ? "text" : "bullet",
            level: Math.min(4, Math.floor(indent / 2)),
          },
        });
      } else {
        let text = raw.replace(/^ {0,3}(?:>[ \t]?)+/, "");
        if (/^\s*\|.*\|\s*$/.test(text))
          text = text
            .trim()
            .replace(/^\||\|$/g, "")
            .split("|")
            .map((c) => c.trim())
            .join(" · ");
        out.push({ type: "line", line: { text, kind: "text", level: 0 } });
      }
    }
  }
  return out;
}

/**
 * Slides from Markdown. With `---` rules, each section is a slide titled by its first heading;
 * otherwise each `#` or `##` heading opens a slide. Long slides continue on a `(suite)` slide.
 */
export function parseMarkdownSlides(title: string, markdown: string): Slide[] {
  const docTitle = clip(stripInline(title), MAX_TITLE_CHARS) || "Document";
  const all = blocks(markdown);
  const byRules = all.some((block) => block.type === "rule");
  const sections: Array<{ title: string | null; lines: SlideLine[] }> = [];
  let current: { title: string | null; lines: SlideLine[] } = {
    title: null,
    lines: [],
  };
  const flush = () => {
    if (current.title !== null || current.lines.length) sections.push(current);
    current = { title: null, lines: [] };
  };
  for (const block of all) {
    if (block.type === "rule") flush();
    else if (block.type === "heading") {
      if (
        byRules
          ? current.title === null && !current.lines.length
          : block.level <= 2
      ) {
        if (!byRules) flush();
        current.title = block.text;
      } else
        current.lines.push({ text: block.text, kind: "heading", level: 0 });
    } else current.lines.push(block.line);
  }
  flush();

  const slides: Slide[] = [];
  for (const [index, section] of sections.entries()) {
    const heading = clip(stripInline(section.title ?? ""), MAX_TITLE_CHARS);
    const name =
      heading || (index === 0 ? docTitle : `${docTitle} (${index + 1})`);
    const lines = section.lines
      .map((line) => ({
        ...line,
        text: clip(stripInline(line.text), MAX_LINE_CHARS),
      }))
      .filter((line) => line.text);
    if (!lines.length) slides.push({ title: name, lines: [] });
    for (let start = 0; start < lines.length; start += MAX_LINES_PER_SLIDE)
      slides.push({
        title: start ? `${name} (suite)` : name,
        lines: lines.slice(start, start + MAX_LINES_PER_SLIDE),
      });
  }
  if (!slides.length) return [{ title: docTitle, lines: [] }];
  if (slides.length > MAX_SLIDES) {
    const kept = slides.slice(0, MAX_SLIDES);
    const last = kept[MAX_SLIDES - 1]!;
    last.lines = [
      ...last.lines.slice(0, MAX_LINES_PER_SLIDE - 1),
      {
        text: `Présentation limitée à ${MAX_SLIDES} diapositives : ${slides.length - MAX_SLIDES} non exportées. Le document complet reste dans EzraBot.`,
        kind: "text",
        level: 0,
      },
    ];
    return kept;
  }
  return slides;
}

const SLIDE_W = 12192000;
const SLIDE_H = 6858000;
const MARGIN = 609600;
const TITLE_BOX = {
  x: MARGIN,
  y: 457200,
  cx: SLIDE_W - 2 * MARGIN,
  cy: 1143000,
};
const BODY_BOX = {
  x: MARGIN,
  y: 1752600,
  cx: SLIDE_W - 2 * MARGIN,
  cy: 4648200,
};
const XMLNS = `xmlns:a="${NS_A}" xmlns:r="${NS_R}" xmlns:p="${NS_P}"`;
const GROUP = `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>`;
const xfrm = (box: typeof TITLE_BOX) =>
  `<a:xfrm><a:off x="${box.x}" y="${box.y}"/><a:ext cx="${box.cx}" cy="${box.cy}"/></a:xfrm>`;

function shape(
  id: number,
  name: string,
  placeholder: string,
  box: typeof TITLE_BOX | null,
  bodyPr: string,
  paragraphs: string,
): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr>${placeholder}</p:nvPr></p:nvSpPr><p:spPr>${box ? xfrm(box) : ""}</p:spPr><p:txBody>${bodyPr}<a:lstStyle/>${paragraphs}</p:txBody></p:sp>`;
}

const EMPTY_PARAGRAPH = '<a:p><a:endParaRPr lang="fr-FR"/></a:p>';
const TITLE_PH = '<p:ph type="title"/>';
const BODY_PH = '<p:ph idx="1"/>';
const BODY_PR =
  '<a:bodyPr wrap="square" anchor="t"><a:normAutofit/></a:bodyPr>';
const TITLE_PR =
  '<a:bodyPr wrap="square" anchor="b"><a:normAutofit/></a:bodyPr>';

function bodyParagraph(line: SlideLine, size: number): string {
  const indent = 342900;
  const pPr =
    line.kind === "bullet"
      ? `<a:pPr marL="${indent * (line.level + 1)}" lvl="${line.level}" indent="-${indent}"><a:buFont typeface="Arial"/><a:buChar char="•"/></a:pPr>`
      : '<a:pPr marL="0" indent="0"><a:buNone/></a:pPr>';
  const bold = line.kind === "heading" ? ' b="1"' : "";
  return `<a:p>${pPr}<a:r><a:rPr lang="fr-FR" sz="${size}"${bold} dirty="0"/><a:t>${xmlText(line.text)}</a:t></a:r></a:p>`;
}

function slideXml(slide: Slide): string {
  const size = slide.lines.length > 6 ? 1800 : 2200;
  const title = shape(
    2,
    "Titre 1",
    TITLE_PH,
    TITLE_BOX,
    TITLE_PR,
    `<a:p><a:r><a:rPr lang="fr-FR" dirty="0"/><a:t>${xmlText(slide.title)}</a:t></a:r></a:p>`,
  );
  const body = slide.lines.length
    ? shape(
        3,
        "Contenu 2",
        BODY_PH,
        BODY_BOX,
        BODY_PR,
        slide.lines.map((line) => bodyParagraph(line, size)).join(""),
      )
    : "";
  return `<p:sld ${XMLNS}><p:cSld><p:spTree>${GROUP}${title}${body}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
}

const font = (face: string) =>
  `<a:latin typeface="${face}"/><a:ea typeface=""/><a:cs typeface=""/>`;
const solid = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>';
const THEME = `<a:theme xmlns:a="${NS_A}" name="EzraBot"><a:themeElements><a:clrScheme name="EzraBot"><a:dk1><a:srgbClr val="20211F"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="3B3D39"/></a:dk2><a:lt2><a:srgbClr val="F4F4F1"/></a:lt2><a:accent1><a:srgbClr val="2F6F5E"/></a:accent1><a:accent2><a:srgbClr val="C2683A"/></a:accent2><a:accent3><a:srgbClr val="4C6FA8"/></a:accent3><a:accent4><a:srgbClr val="9A7B2F"/></a:accent4><a:accent5><a:srgbClr val="7A4E8C"/></a:accent5><a:accent6><a:srgbClr val="5E7D2F"/></a:accent6><a:hlink><a:srgbClr val="2F5FA8"/></a:hlink><a:folHlink><a:srgbClr val="6B4E8C"/></a:folHlink></a:clrScheme><a:fontScheme name="EzraBot"><a:majorFont>${font("Calibri")}</a:majorFont><a:minorFont>${font("Calibri")}</a:minorFont></a:fontScheme><a:fmtScheme name="EzraBot"><a:fillStyleLst>${solid.repeat(3)}</a:fillStyleLst><a:lnStyleLst>${`<a:ln w="6350">${solid}</a:ln>`.repeat(3)}</a:lnStyleLst><a:effectStyleLst>${"<a:effectStyle><a:effectLst/></a:effectStyle>".repeat(3)}</a:effectStyleLst><a:bgFillStyleLst>${solid.repeat(3)}</a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;

const level = (n: number, size: number) =>
  `<a:lvl${n}pPr marL="${342900 * n}" indent="-342900" algn="l"><a:spcBef><a:spcPts val="600"/></a:spcBef><a:buFont typeface="Arial"/><a:buChar char="•"/><a:defRPr sz="${size}"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:lvl${n}pPr>`;
const MASTER = `<p:sldMaster ${XMLNS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GROUP}${shape(2, "Titre", '<p:ph type="title"/>', TITLE_BOX, TITLE_PR, EMPTY_PARAGRAPH)}${shape(3, "Texte", '<p:ph type="body" idx="1"/>', BODY_BOX, BODY_PR, EMPTY_PARAGRAPH)}</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr algn="l"><a:defRPr sz="3600" b="1"><a:solidFill><a:schemeClr val="tx1"/></a:solidFill><a:latin typeface="+mj-lt"/><a:ea typeface="+mj-ea"/><a:cs typeface="+mj-cs"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle>${[1, 2, 3, 4, 5].map((n) => level(n, n === 1 ? 2200 : 2000)).join("")}</p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`;
const LAYOUT = `<p:sldLayout ${XMLNS} type="obj" preserve="1"><p:cSld name="Titre et contenu"><p:spTree>${GROUP}${shape(2, "Titre 1", TITLE_PH, null, "<a:bodyPr/>", EMPTY_PARAGRAPH)}${shape(3, "Contenu 2", BODY_PH, null, "<a:bodyPr/>", EMPTY_PARAGRAPH)}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;

/** A 16:9 deck: one master, one "title and content" layout, one slide per Markdown section. */
export function buildPptx({
  title,
  markdown,
}: {
  title: string;
  markdown: string;
}): Uint8Array<ArrayBuffer> {
  const slides = parseMarkdownSlides(title, markdown);
  const slideIds = slides
    .map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 3}"/>`)
    .join("");
  const extra = slides.length + 3;
  return buildZip([
    part(
      "[Content_Types].xml",
      contentTypes([
        ["/ppt/presentation.xml", "presentationml.presentation.main+xml"],
        [
          "/ppt/slideMasters/slideMaster1.xml",
          "presentationml.slideMaster+xml",
        ],
        [
          "/ppt/slideLayouts/slideLayout1.xml",
          "presentationml.slideLayout+xml",
        ],
        ["/ppt/theme/theme1.xml", "theme+xml"],
        ["/ppt/presProps.xml", "presentationml.presProps+xml"],
        ["/ppt/viewProps.xml", "presentationml.viewProps+xml"],
        ["/ppt/tableStyles.xml", "presentationml.tableStyles+xml"],
        ...slides.map((_, i): [string, string] => [
          `/ppt/slides/slide${i + 1}.xml`,
          "presentationml.slide+xml",
        ]),
      ]),
    ),
    part("_rels/.rels", rootRels("ppt/presentation.xml")),
    part(
      "ppt/presentation.xml",
      `<p:presentation ${XMLNS} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slideIds}</p:sldIdLst><p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    ),
    part(
      "ppt/_rels/presentation.xml.rels",
      relationships([
        ["rId1", "slideMaster", "slideMasters/slideMaster1.xml"],
        ["rId2", "theme", "theme/theme1.xml"],
        ...slides.map((_, i): [string, string, string] => [
          `rId${i + 3}`,
          "slide",
          `slides/slide${i + 1}.xml`,
        ]),
        [`rId${extra}`, "presProps", "presProps.xml"],
        [`rId${extra + 1}`, "viewProps", "viewProps.xml"],
        [`rId${extra + 2}`, "tableStyles", "tableStyles.xml"],
      ]),
    ),
    part("ppt/presProps.xml", `<p:presentationPr ${XMLNS}/>`),
    part(
      "ppt/viewProps.xml",
      `<p:viewPr ${XMLNS}><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>`,
    ),
    part(
      "ppt/tableStyles.xml",
      `<a:tblStyleLst xmlns:a="${NS_A}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`,
    ),
    part("ppt/slideMasters/slideMaster1.xml", MASTER),
    part(
      "ppt/slideMasters/_rels/slideMaster1.xml.rels",
      relationships([
        ["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
        ["rId2", "theme", "../theme/theme1.xml"],
      ]),
    ),
    part("ppt/slideLayouts/slideLayout1.xml", LAYOUT),
    part(
      "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
      relationships([
        ["rId1", "slideMaster", "../slideMasters/slideMaster1.xml"],
      ]),
    ),
    part("ppt/theme/theme1.xml", THEME),
    ...slides.flatMap((slide, i) => [
      part(`ppt/slides/slide${i + 1}.xml`, slideXml(slide)),
      part(
        `ppt/slides/_rels/slide${i + 1}.xml.rels`,
        relationships([
          ["rId1", "slideLayout", "../slideLayouts/slideLayout1.xml"],
        ]),
      ),
    ]),
  ]);
}
