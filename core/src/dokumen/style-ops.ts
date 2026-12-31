import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import JSZip from 'jszip';
import { documentPaths, type DocumentState, type StyleOp } from './document.ts';
import { newStyleOpId } from './store.ts';
import { readConfinedFile, writeConfinedFile } from '../path-confinement.ts';
import { escapeXmlAttribute } from '../text-safety.ts';

/**
 * DOCX re-layout (design decision 5): deterministic style operations,
 * never the model. The engine reads the document's CURRENT style state
 * (section margins, default font/size, line spacing, heading
 * numbering), the user names a target, the change list is STAGED in
 * the panel, and "Terapkan" applies it by rewriting the DOCX package
 * XML. The original file is never overwritten — output is a new DOCX.
 * Only structured style properties change; content, tables, and
 * images are not reconstructed.
 */

export type DocxStyleState = {
  /** Margins in cm: [top, right, bottom, left] (first section). */
  marginsCm: [number, number, number, number];
  font: string;
  fontSizePt: number;
  lineSpacing: number;
  headingNumbered: boolean;
  headingFont: string;
  sections: number;
};

export type StyleTarget = {
  marginsCm?: [number, number, number, number];
  font?: string;
  fontSizePt?: number;
  lineSpacing?: number;
  headingNumbered?: boolean;
  headingFont?: string;
};

const TWIPS_PER_CM = 567;

async function loadZip(absPath: string): Promise<JSZip> {
  const bytes = await readFile(absPath);
  return JSZip.loadAsync(bytes);
}

async function loadZipBytes(bytes: Buffer): Promise<JSZip> {
  return JSZip.loadAsync(bytes);
}

function numAttr(xml: string, tag: string, attr: string): number | null {
  const value = xmlAttrValue(xml, tag, attr);
  return value !== null && /^[0-9.-]{1,32}$/.test(value) ? Number(value) : null;
}

export async function inspectDocxStyles(absPath: string): Promise<DocxStyleState> {
  const zip = await loadZip(absPath);
  const documentXml = (await zip.file('word/document.xml')?.async('string')) ?? '';
  const stylesXml = (await zip.file('word/styles.xml')?.async('string')) ?? '';

  const pgMarBlocks: string[] = [];
  for (let cursor = 0;;) {
    const tag = findXmlTag(documentXml, 'pgMar', cursor);
    if (!tag) break;
    pgMarBlocks.push(tag.raw);
    cursor = tag.end;
  }
  const first = pgMarBlocks[0] ?? '';
  const marginsCm: [number, number, number, number] = [
    Math.round(((numAttr(first, 'pgMar', 'top') ?? 1440) / TWIPS_PER_CM) * 100) / 100,
    Math.round(((numAttr(first, 'pgMar', 'right') ?? 1440) / TWIPS_PER_CM) * 100) / 100,
    Math.round(((numAttr(first, 'pgMar', 'bottom') ?? 1440) / TWIPS_PER_CM) * 100) / 100,
    Math.round(((numAttr(first, 'pgMar', 'left') ?? 1440) / TWIPS_PER_CM) * 100) / 100,
  ];

  const docDefaults = elementRange(stylesXml, 'docDefaults')?.inner ?? '';
  const font = xmlAttrValue(docDefaults, 'rFonts', 'ascii') || 'Calibri';
  const szVal = xmlAttrValue(docDefaults, 'sz', 'val');
  const fontSizePt = szVal && /^\d{1,9}$/.test(szVal) ? Number(szVal) / 2 : 11;
  const lineVal = xmlAttrValue(docDefaults, 'spacing', 'line');
  const lineSpacing = lineVal && /^\d{1,9}$/.test(lineVal) ? Number(lineVal) / 240 : 1;
  const headingBlock = headingStyleRange(stylesXml)?.block ?? '';
  const headingFont = xmlAttrValue(headingBlock, 'rFonts', 'ascii') || font;

  return {
    marginsCm,
    font,
    fontSizePt,
    lineSpacing: Math.round(lineSpacing * 100) / 100,
    headingNumbered: headingBlock.includes('<w:numPr>'),
    headingFont,
    sections: Math.max(1, pgMarBlocks.length),
  };
}

const fmtMargins = (m: [number, number, number, number]): string => `margin ${m.map((v) => v.toFixed(2).replace(/\.?0+$/, '')).join('/')} cm (atas/kanan/bawah/kiri)`;

/** Build the staged change list (before → after) for a target; only real changes are staged. */
export function proposeStyleOps(current: DocxStyleState, target: StyleTarget): StyleOp[] {
  const ops: StyleOp[] = [];
  const push = (targetName: string, before: string, after: string): void => {
    if (before !== after) ops.push({ id: newStyleOpId(), target: targetName, before, after, applied: false });
  };
  if (target.marginsCm) push('margin', fmtMargins(current.marginsCm), fmtMargins(target.marginsCm));
  if (target.font) push('font', `font ${current.font}`, `font ${target.font}`);
  if (target.fontSizePt) push('fontSize', `ukuran font ${current.fontSizePt} pt`, `ukuran font ${target.fontSizePt} pt`);
  if (target.lineSpacing) push('lineSpacing', `spasi ${current.lineSpacing}`, `spasi ${target.lineSpacing}`);
  if (target.headingFont) push('headingFont', `font heading ${current.headingFont}`, `font heading ${target.headingFont}`);
  if (target.headingNumbered !== undefined) {
    push('headingNumbering', current.headingNumbered ? 'heading bernomor' : 'heading tanpa nomor', target.headingNumbered ? 'heading bernomor' : 'heading tanpa nomor');
  }
  return ops;
}

/**
 * Parse a re-layout instruction deterministically (no model): "margin
 * 4-3-3-3, Times New Roman 12, spasi 1.5, heading bernomor". Returns
 * null when nothing parseable was found.
 */
export function parseStyleInstruction(text: string): StyleTarget | null {
  const target: StyleTarget = {};
  const margin = text.match(/margin[ \t]{0,8}:?[ \t]{0,8}(\d{1,9}(?:[.,]\d{1,9})?)[ \t]{0,8}[-/][ \t]{0,8}(\d{1,9}(?:[.,]\d{1,9})?)[ \t]{0,8}[-/][ \t]{0,8}(\d{1,9}(?:[.,]\d{1,9})?)[ \t]{0,8}[-/][ \t]{0,8}(\d{1,9}(?:[.,]\d{1,9})?)/i);
  if (margin) {
    target.marginsCm = [margin[1], margin[2], margin[3], margin[4]].map((v) => Number(v!.replace(',', '.'))) as [number, number, number, number];
  }
  const spasi = text.match(/spasi[ \t]{0,8}:?[ \t]{0,8}(\d{1,9}(?:[.,]\d{1,9})?)/i);
  if (spasi) target.lineSpacing = Number(spasi[1]!.replace(',', '.'));
  if (/heading[ \t]{0,8}(bernomor|ber-number|dinomori|numbered)/i.test(text)) target.headingNumbered = true;
  if (/heading[ \t]{0,8}(tanpa nomor|tidak bernomor|unnumbered)/i.test(text)) target.headingNumbered = false;
  const font = text.match(/(?:font|huruf)[ \t]{0,8}:?[ \t]{0,8}([A-Za-z][A-Za-z0-9 ]{1,30}?)(?:[ \t]{0,8},|[ \t]{1,8}\d{1,9}[ \t]{0,8}(?:pt)?\b|$)/i);
  if (font) target.font = font[1]!.trim();
  const size = text.match(/(\d{1,2}(?:[.,]\d)?)\s*(?:pt|point)\b/i) ?? text.match(/(?:font|huruf)[^0-9]{0,20}(\d{1,2})\b/i);
  if (size) target.fontSizePt = Number(size[1]!.replace(',', '.'));
  return Object.keys(target).length > 0 ? target : null;
}

type XmlTag = { start: number; end: number; raw: string; selfClosing: boolean };

/** Find the next `<w:name ...>` tag by scanning (quote-aware), never regex. */
function findXmlTag(xml: string, name: string, from = 0): XmlTag | null {
  const needle = `<w:${name}`;
  let at = xml.indexOf(needle, from);
  while (at >= 0) {
    const after = xml[at + needle.length];
    if (after === '>' || after === '/' || after === ' ' || after === '\t' || after === '\n' || after === '\r') {
      let quote: string | undefined;
      for (let i = at + needle.length; i < xml.length; i += 1) {
        const c = xml[i]!;
        if (quote) {
          if (c === quote) quote = undefined;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '>') {
          const raw = xml.slice(at, i + 1);
          return { start: at, end: i + 1, raw, selfClosing: raw.endsWith('/>') };
        }
      }
      return null;
    }
    at = xml.indexOf(needle, at + needle.length);
  }
  return null;
}

function xmlAttrValue(xml: string, name: string, attr: string): string | null {
  const tag = findXmlTag(xml, name);
  if (!tag) return null;
  const needle = `w:${attr}="`;
  const at = tag.raw.indexOf(needle);
  if (at < 0) return null;
  const valueStart = at + needle.length;
  const valueEnd = tag.raw.indexOf('"', valueStart);
  return valueEnd < 0 ? null : tag.raw.slice(valueStart, valueEnd);
}

function setAttrInTag(raw: string, attr: string, value: string, extraIfMissing = ''): string {
  const needle = `w:${attr}="`;
  const at = raw.indexOf(needle);
  const escaped = escapeXmlAttribute(value);
  if (at >= 0) {
    const valueStart = at + needle.length;
    const valueEnd = raw.indexOf('"', valueStart);
    if (valueEnd >= 0) return `${raw.slice(0, valueStart)}${escaped}${raw.slice(valueEnd)}`;
  }
  if (raw.endsWith('/>')) return `${raw.slice(0, -2)} w:${attr}="${escaped}"${extraIfMissing}/>`;
  return `${raw.slice(0, -1)} w:${attr}="${escaped}"${extraIfMissing}>`;
}

function setFirstTagAttr(xml: string, name: string, attr: string, value: string, extraIfMissing = ''): string | null {
  const tag = findXmlTag(xml, name);
  if (!tag) return null;
  return xml.slice(0, tag.start) + setAttrInTag(tag.raw, attr, value, extraIfMissing) + xml.slice(tag.end);
}

/** Inner XML + range of the first `<w:name>...</w:name>` element. */
function elementRange(xml: string, name: string): { start: number; end: number; inner: string } | null {
  const open = findXmlTag(xml, name);
  if (!open || open.selfClosing) return null;
  const close = xml.indexOf(`</w:${name}>`, open.end);
  if (close < 0) return null;
  return { start: open.start, end: close + `</w:${name}>`.length, inner: xml.slice(open.end, close) };
}

/** Range of the Heading1 style element, located by its styleId attribute. */
function headingStyleRange(xml: string): { start: number; end: number; block: string } | null {
  let from = 0;
  for (;;) {
    const tag = findXmlTag(xml, 'style', from);
    if (!tag) return null;
    if (tag.raw.includes('w:styleId="Heading1"')) {
      const close = xml.indexOf('</w:style>', tag.end);
      if (close < 0) return null;
      const end = close + '</w:style>'.length;
      return { start: tag.start, end, block: xml.slice(tag.start, end) };
    }
    from = tag.end;
  }
}

async function ensureNumbering(zip: JSZip): Promise<void> {
  const numberingPath = 'word/numbering.xml';
  let xml = await zip.file(numberingPath)?.async('string');
  if (!xml) {
    xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"></w:numbering>`;
    // Content types + relationship for the new part.
    let contentTypes = (await zip.file('[Content_Types].xml')?.async('string')) ?? '';
    if (!contentTypes.includes('/word/numbering.xml')) {
      contentTypes = contentTypes.replace('</Types>', '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>');
      zip.file('[Content_Types].xml', contentTypes);
    }
    let rels = (await zip.file('word/_rels/document.xml.rels')?.async('string')) ?? '';
    if (!rels.includes('numbering.xml')) {
      const ids = [...rels.matchAll(/Id="rId(\d+)"/g)].map((m) => Number(m[1]));
      const nextId = (ids.length ? Math.max(...ids) : 0) + 1;
      rels = rels.replace('</Relationships>', `<Relationship Id="rId${nextId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/></Relationships>`);
      zip.file('word/_rels/document.xml.rels', rels);
    }
  }
  if (!xml.includes('w:abstractNumId="9871"')) {
    const abstract = `<w:abstractNum w:abstractNumId="9871"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="0" w:hanging="0"/></w:pPr></w:lvl></w:abstractNum>`;
    const num = `<w:num w:numId="9871"><w:abstractNumId w:val="9871"/></w:num>`;
    xml = xml.replace('</w:numbering>', `${abstract}${num}</w:numbering>`);
  }
  zip.file(numberingPath, xml);
}

/**
 * Apply staged ops to a copy of the DOCX; returns the new file's path.
 * The input file is opened read-only — the original stays byte-identical.
 */
export async function applyStyleOps(
  root: string,
  doc: DocumentState,
  inputAbsPath: string,
  ops: StyleOp[],
): Promise<{ path: string; bytes: number }> {
  const zip = await loadZipBytes(await readConfinedFile(root, inputAbsPath));
  const target: StyleTarget = {};
  for (const op of ops) {
    if (op.target === 'margin') {
      const nums = op.after.match(/(\d{1,9}(?:\.\d{1,9})?)\/(\d{1,9}(?:\.\d{1,9})?)\/(\d{1,9}(?:\.\d{1,9})?)\/(\d{1,9}(?:\.\d{1,9})?)/);
      if (nums) target.marginsCm = [nums[1], nums[2], nums[3], nums[4]].map(Number) as [number, number, number, number];
    } else if (op.target === 'font') target.font = op.after.replace(/^font[ \t]{1,8}/, '');
    else if (op.target === 'headingFont') target.headingFont = op.after.replace(/^font heading[ \t]{1,8}/, '');
    else if (op.target === 'fontSize') target.fontSizePt = Number(op.after.match(/(\d{1,9}(?:\.\d{1,9})?)/)?.[1]);
    else if (op.target === 'lineSpacing') target.lineSpacing = Number(op.after.match(/(\d{1,9}(?:\.\d{1,9})?)/)?.[1]);
    else if (op.target === 'headingNumbering') target.headingNumbered = op.after.includes('bernomor') && !op.after.includes('tanpa');
  }

  let documentXml = (await zip.file('word/document.xml')?.async('string')) ?? '';
  let stylesXml = (await zip.file('word/styles.xml')?.async('string')) ?? '';

  if (target.marginsCm) {
    const [top, right, bottom, left] = target.marginsCm.map((cm) => String(Math.round(cm * TWIPS_PER_CM)));
    let out = '';
    let cursor = 0;
    for (;;) {
      const tag = findXmlTag(documentXml, 'pgMar', cursor);
      if (!tag) break;
      out += documentXml.slice(cursor, tag.start);
      let next = tag.raw;
      for (const [attr, val] of [['top', top], ['right', right], ['bottom', bottom], ['left', left]] as const) {
        next = setAttrInTag(next, attr, val!);
      }
      out += next;
      cursor = tag.end;
    }
    documentXml = out + documentXml.slice(cursor);
  }

  const applyToDefaults = (xml: string): string => {
    const range = elementRange(xml, 'docDefaults');
    if (!range) return xml;
    let defaults = range.inner;
    // docDefaults children may be empty self-closed elements (the docx
    // library writes <w:rPrDefault/>) — expand them so properties can
    // be CREATED, not only rewritten.
    const ensureChild = (defaultsXml: string, tag: string, inner: string): string => {
      if (defaultsXml.includes(`<w:${tag}>`)) return defaultsXml;
      const selfClosed = findXmlTag(defaultsXml, tag);
      if (selfClosed?.selfClosing) {
        return defaultsXml.slice(0, selfClosed.start) + `<w:${tag}>${inner}</w:${tag}>` + defaultsXml.slice(selfClosed.end);
      }
      return `<w:${tag}>${inner}</w:${tag}>${defaultsXml}`;
    };
    if (target.font || target.fontSizePt) {
      defaults = ensureChild(defaults, 'rPrDefault', '<w:rPr></w:rPr>');
    }
    if (target.lineSpacing) {
      defaults = ensureChild(defaults, 'pPrDefault', '<w:pPr></w:pPr>');
    }
    if (target.font) {
      const rFonts = findXmlTag(defaults, 'rFonts');
      if (rFonts) {
        let next = rFonts.raw;
        for (const attr of ['ascii', 'hAnsi', 'cs']) next = setAttrInTag(next, attr, target.font);
        defaults = defaults.slice(0, rFonts.start) + next + defaults.slice(rFonts.end);
      } else {
        const font = escapeXmlAttribute(target.font);
        defaults = defaults.replace('<w:rPr>', `<w:rPr><w:rFonts w:ascii="${font}" w:hAnsi="${font}" w:cs="${font}"/>`);
      }
    }
    if (target.fontSizePt) {
      const half = String(Math.round(target.fontSizePt * 2));
      defaults = setFirstTagAttr(defaults, 'sz', 'val', half)
        ?? defaults.replace('</w:rPr>', `<w:sz w:val="${half}"/><w:szCs w:val="${half}"/></w:rPr>`);
    }
    if (target.lineSpacing) {
      const line = String(Math.round(target.lineSpacing * 240));
      defaults = setFirstTagAttr(defaults, 'spacing', 'line', line, ' w:lineRule="auto"')
        ?? defaults.replace('</w:pPr>', `<w:spacing w:line="${line}" w:lineRule="auto"/></w:pPr>`);
    }
    return xml.slice(0, range.start) + `<w:docDefaults>${defaults}</w:docDefaults>` + xml.slice(range.end);
  };
  stylesXml = applyToDefaults(stylesXml);

  if (target.headingFont) {
    const range = headingStyleRange(stylesXml);
    if (range) {
      const updated = setFirstTagAttr(range.block, 'rFonts', 'ascii', target.headingFont);
      if (updated) stylesXml = stylesXml.slice(0, range.start) + updated + stylesXml.slice(range.end);
    }
  }

  if (target.headingNumbered === true) {
    await ensureNumbering(zip);
    const range = headingStyleRange(stylesXml);
    if (range && !range.block.includes('<w:numPr>')) {
      let block = range.block;
      if (block.includes('<w:pPr>')) {
        block = block.replace('<w:pPr>', '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="9871"/></w:numPr>');
      } else if (block.includes('<w:rPr>')) {
        block = block.replace('<w:rPr>', '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="9871"/></w:numPr></w:pPr><w:rPr>');
      } else {
        block = block.replace('</w:style>', '<w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="9871"/></w:numPr></w:pPr></w:style>');
      }
      stylesXml = stylesXml.slice(0, range.start) + block + stylesXml.slice(range.end);
    }
  } else if (target.headingNumbered === false) {
    const range = headingStyleRange(stylesXml);
    if (range && range.block.includes('<w:numPr>')) {
      const numPr = elementRange(range.block, 'numPr');
      if (numPr) {
        const block = range.block.slice(0, numPr.start) + range.block.slice(numPr.end);
        stylesXml = stylesXml.slice(0, range.start) + block + stylesXml.slice(range.end);
      }
    }
  }

  zip.file('word/document.xml', documentXml);
  zip.file('word/styles.xml', stylesXml);

  documentPaths(root, doc.id);
  const base = basename(inputAbsPath).replace(/\.docx$/i, '');
  const name = `${base}-tata-ulang.docx`;
  const buffer = await zip.generateAsync({ type: 'nodebuffer' });
  await writeConfinedFile(root, join('.daedalus', 'documents', doc.id, 'exports', name), buffer);
  for (const op of ops) op.applied = true;
  return { path: `.daedalus/documents/${doc.id}/exports/${name}`, bytes: buffer.length };
}
