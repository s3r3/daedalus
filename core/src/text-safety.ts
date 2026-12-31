/**
 * Linear-time text helpers for untrusted/library input.
 *
 * CodeQL correctly flagged several regexes whose adjacent quantifiers could
 * backtrack polynomially. These helpers deliberately use single-pass scans
 * (or bounded character loops) instead of trying to make those expressions
 * merely look safer. They are dependency-free so browser-imported modules can
 * use the slug/trim helpers too.
 */

export function trimChars(value: string, chars: string, side: 'both' | 'start' | 'end' = 'both'): string {
  let start = 0;
  let end = value.length;
  if (side !== 'end') {
    while (start < end && chars.includes(value[start]!)) start += 1;
  }
  if (side !== 'start') {
    while (end > start && chars.includes(value[end - 1]!)) end -= 1;
  }
  return value.slice(start, end);
}

export function slugifyAscii(
  value: string,
  fallback: string,
  options: { maxLength?: number; stripDiacritics?: boolean } = {},
): string {
  let normalized = value.toLowerCase().normalize('NFKD');
  if (options.stripDiacritics) normalized = normalized.replace(/[\u0300-\u036f]/g, '');
  let slug = '';
  let pendingDash = false;
  for (const char of normalized) {
    const isSlugChar = (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9');
    if (isSlugChar) {
      if (pendingDash && slug.length > 0) slug += '-';
      slug += char;
      pendingDash = false;
    } else {
      pendingDash = true;
    }
  }
  if (options.maxLength !== undefined) slug = trimChars(slug.slice(0, options.maxLength), '-', 'end');
  return slug.length > 0 ? slug : fallback;
}

const BASE_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/**
 * Decode HTML entities exactly once. A sequential replace chain turns
 * `&amp;lt;` into `<` (double unescaping); this scanner emits `&lt;`, which
 * is the single-decoded text the author actually encoded.
 */
export function decodeHtmlEntitiesOnce(
  text: string,
  extraEntities: Record<string, string> = {},
): string {
  let out = '';
  let i = 0;
  let nextSemi = text.indexOf(';');
  while (i < text.length) {
    const amp = text.indexOf('&', i);
    if (amp < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, amp);
    while (nextSemi >= 0 && nextSemi <= amp) nextSemi = text.indexOf(';', nextSemi + 1);
    const semi = nextSemi;
    // Longest entity we support is well under this bound; bounding the scan
    // also keeps a page full of bare ampersands linear.
    if (semi < 0 || semi - amp > 32) {
      out += '&';
      i = amp + 1;
      continue;
    }
    const body = text.slice(amp + 1, semi);
    let decoded: string | undefined;
    if (body.startsWith('#')) {
      const numeric = body.slice(1);
      const isHex = numeric.startsWith('x') || numeric.startsWith('X');
      const digits = isHex ? numeric.slice(1) : numeric;
      if (digits.length > 0 && (isHex ? /^[0-9a-f]+$/i : /^\d+$/).test(digits)) {
        const code = Number.parseInt(digits, isHex ? 16 : 10);
        if (code >= 0 && code <= 0x10ffff) decoded = String.fromCodePoint(code);
      }
    } else if (/^[a-z]+$/i.test(body)) {
      decoded = extraEntities[body.toLowerCase()] ?? BASE_ENTITIES[body.toLowerCase()];
    }
    if (decoded === undefined) {
      out += '&';
      i = amp + 1;
    } else {
      out += decoded;
      i = semi + 1;
    }
  }
  return out;
}

type ParsedTag = {
  name: string;
  closing: boolean;
  selfClosing: boolean;
  end: number; // index just after '>'
  raw: string;
};

function parseTag(html: string, lt: number): ParsedTag | null {
  let i = lt + 1;
  let closing = false;
  if (html[i] === '/') {
    closing = true;
    i += 1;
  }
  while (i < html.length && (html[i] === ' ' || html[i] === '\t' || html[i] === '\n' || html[i] === '\r')) i += 1;
  const nameStart = i;
  while (i < html.length) {
    const c = html[i]!;
    const ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '-' || c === ':' || c === '_';
    if (!ok) break;
    i += 1;
  }
  if (i === nameStart) return null;
  const name = html.slice(nameStart, i).toLowerCase();
  let quote: string | undefined;
  for (; i < html.length; i += 1) {
    const c = html[i]!;
    if (quote) {
      if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      const raw = html.slice(lt, i + 1);
      return { name, closing, selfClosing: /\/\s*>$/.test(raw), end: i + 1, raw };
    }
  }
  return null;
}

function findClosingTag(lowerHtml: string, html: string, name: string, from: number): number {
  const needle = `</${name}`;
  let at = lowerHtml.indexOf(needle, from);
  while (at >= 0) {
    const tag = parseTag(html, at);
    if (tag?.closing && tag.name === name) return tag.end;
    at = lowerHtml.indexOf(needle, at + needle.length);
  }
  return html.length;
}

export type HtmlTextOptions = {
  /** Elements whose whole body is dropped (script/style/...). */
  removeBlocks?: ReadonlySet<string>;
  /** Closing tags that become a newline instead of a space. */
  newlineOnClose?: ReadonlySet<string>;
  extraEntities?: Record<string, string>;
  decodeEntities?: boolean;
};

/** Strip HTML to text with a single linear scan (no tag regexes). */
export function htmlToPlainText(html: string, options: HtmlTextOptions = {}): string {
  const removeBlocks = options.removeBlocks ?? new Set(['script', 'style']);
  const newlineOnClose = options.newlineOnClose ?? new Set<string>();
  const lowerHtml = html.toLowerCase();
  let out = '';
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      out += html.slice(i);
      break;
    }
    out += html.slice(i, lt);
    if (html.indexOf('>', lt) < 0) {
      // No tag can close in the remainder; emitting it verbatim keeps
      // inputs like '<a<a<a...' linear instead of rescanning per '<'.
      out += html.slice(lt);
      break;
    }
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      out += ' ';
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const tag = parseTag(html, lt);
    if (!tag) {
      out += '<';
      i = lt + 1;
      continue;
    }
    if (!tag.closing && !tag.selfClosing && removeBlocks.has(tag.name)) {
      out += ' ';
      i = findClosingTag(lowerHtml, html, tag.name, tag.end);
      continue;
    }
    if (tag.name === 'br') out += '\n';
    else if (tag.closing && newlineOnClose.has(tag.name)) out += '\n';
    else if (!tag.closing && tag.name === 'li' && newlineOnClose.size > 0) out += '\n- ';
    else out += ' ';
    i = tag.end;
  }
  return options.decodeEntities === false ? out : decodeHtmlEntitiesOnce(out, options.extraEntities);
}

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function parseAttributes(rawTag: string): Map<string, string> {
  const attrs = new Map<string, string>();
  let i = 1;
  if (rawTag[i] === '/') i += 1;
  while (i < rawTag.length && !/\s/.test(rawTag[i]!) && rawTag[i] !== '>') i += 1;
  while (i < rawTag.length) {
    while (i < rawTag.length && (/\s/.test(rawTag[i]!) || rawTag[i] === '/')) i += 1;
    if (i >= rawTag.length || rawTag[i] === '>') break;
    const nameStart = i;
    while (i < rawTag.length && !/[\s=/>]/.test(rawTag[i]!)) i += 1;
    const name = rawTag.slice(nameStart, i).toLowerCase();
    while (i < rawTag.length && /\s/.test(rawTag[i]!)) i += 1;
    let value = '';
    if (rawTag[i] === '=') {
      i += 1;
      while (i < rawTag.length && /\s/.test(rawTag[i]!)) i += 1;
      const quote = rawTag[i];
      if (quote === '"' || quote === "'") {
        i += 1;
        const valueStart = i;
        while (i < rawTag.length && rawTag[i] !== quote) i += 1;
        value = rawTag.slice(valueStart, i);
        if (i < rawTag.length) i += 1;
      } else {
        const valueStart = i;
        while (i < rawTag.length && !/[\s>]/.test(rawTag[i]!)) i += 1;
        value = rawTag.slice(valueStart, i);
      }
    }
    if (name) attrs.set(name, value);
  }
  return attrs;
}

export type AnchorHit = { href: string; innerHtml: string };

/** Extract `<a class="...">` anchors in one linear scan. */
export function extractAnchorsByClass(html: string, className: string): AnchorHit[] {
  const lowerHtml = html.toLowerCase();
  const hits: AnchorHit[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = lowerHtml.indexOf('<a', i);
    if (lt < 0 || html.indexOf('>', lt) < 0) break;
    const tag = parseTag(html, lt);
    if (!tag || tag.name !== 'a' || tag.closing) {
      i = lt + 2;
      continue;
    }
    const attrs = parseAttributes(tag.raw);
    const classes = (attrs.get('class') ?? '').split(/\s+/);
    if (!classes.includes(className)) {
      i = tag.end;
      continue;
    }
    const closeStart = lowerHtml.indexOf('</a', tag.end);
    if (closeStart < 0) break;
    // Search-result anchors are small; an unbounded inner span copied per
    // anchor would be quadratic on adversarial pages.
    if (closeStart - tag.end > 100_000) break;
    const closeTag = parseTag(html, closeStart);
    hits.push({ href: attrs.get('href') ?? '', innerHtml: html.slice(tag.end, closeStart) });
    i = closeTag?.end ?? closeStart + 3;
  }
  return hits;
}

/** True when text contains a bracketed placeholder such as `[TODO]` or `[nama]`. */
export function hasBracketedPlaceholder(text: string): boolean {
  const lower = text.toLowerCase();
  if (
    lower.includes('[citation needed]') || lower.includes('[todo]') || lower.includes('[tbd]')
    || lower.includes('lorem ipsum')
  ) return true;
  if (/\bxxx+\b/i.test(text)) return true;
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('[', i);
    if (open < 0) return false;
    const close = text.indexOf(']', open + 1);
    if (close < 0) return false;
    // A placeholder is a short bracketed span on one line; a long bracketed
    // passage is prose/code, not a fill-in marker.
    if (close - open <= 200 && !text.slice(open, close).includes('\n')) return true;
    i = open + 1;
  }
  return false;
}

/** Conservative linear-time email shape check (same acceptance as the old regex for sane inputs). */
export function isPlausibleEmail(value: string): boolean {
  const text = value.trim();
  if (text.length === 0 || text.length > 254 || /\s/.test(text)) return false;
  const at = text.indexOf('@');
  if (at <= 0 || at !== text.lastIndexOf('@') || at === text.length - 1) return false;
  const domain = text.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  return dot > 0 && dot < domain.length - 1 && !domain.startsWith('.') && !domain.includes('..');
}

export function urlHostname(value: string): string | null {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function hostnameIs(value: string, expected: string): boolean {
  return urlHostname(value) === expected.toLowerCase();
}

export function escapeRegExp(value: string): string {
  let out = '';
  for (const char of value) {
    if ('\\^$.*+?()[]{}|'.includes(char)) out += '\\';
    out += char;
  }
  return out;
}

export function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
