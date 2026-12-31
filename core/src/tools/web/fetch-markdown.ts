import { lookup as dnsLookup } from 'node:dns/promises';
import type { ToolDefinition } from '../registry.ts';
import type { ToolResult } from '../../contracts.ts';
import {
  FETCH_URL_MAX_BODY_CHARS,
  FETCH_URL_MAX_REDIRECTS,
  FETCH_URL_TIMEOUT_MS,
  capFetchedText,
  checkFetchTargetDns,
  decodeHtmlEntities,
  envAllowHosts,
  validateFetchTarget,
  type FetchUrlImpl,
  type FetchUrlLookup,
  type FetchUrlResponse,
} from './index.ts';

/**
 * web_fetch (web capability stage 1): URL -> clean markdown.
 *
 * fetch_url returns readable *text* for docs pages; web_fetch is the
 * structured successor: title + markdown (headings, links preserved,
 * lists, code blocks, tables), deterministic site handlers that prefer
 * free public APIs (GitHub, arXiv, Wikipedia, npm, Hacker News, Stack
 * Overflow, PyPI, crates.io), and a readability-style generic extractor
 * as fallback. No new dependency: the extractor is a small streaming
 * tokenizer, PDF reuses the dokumen parser (pdfjs-dist, already a core
 * dependency).
 *
 * Safety is identical to fetch_url, by reuse: every URL — the user's,
 * each redirect hop, and every handler API URL — passes
 * validateFetchTarget (scheme + literal private/loopback/link-local/
 * CGNAT/IPv6-disguise refusal) and checkFetchTargetDns (hostname
 * resolving to a private address refused, DNS-rebinding guard) before
 * any request is made. JS-rendered pages are out of scope here; that
 * is the stage-2 browser tool.
 */

export const WEB_FETCH_DEFAULT_MAX_CHARS = 20_000;
export const WEB_FETCH_MAX_CHARS = 60_000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/* ------------------------------------------------------------------ */
/* HTML -> markdown                                                    */
/* ------------------------------------------------------------------ */

const DROP_BLOCKS = ['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'form', 'button', 'select', 'textarea', 'nav', 'footer', 'header', 'aside'];

/* Linear index scanners for untrusted HTML. Regexes like
 * /<!--[\s\S]*?-->/, /<[^>]+>/ and /<title[^>]*>([\s\S]*?)<\/title>/
 * backtrack polynomially on crafted input (CodeQL js/polynomial-redos)
 * and a one-pass tag-strip replace is flagged as incomplete
 * multi-character sanitization. Every scanner below advances its
 * cursor monotonically, so total work stays O(n) in input size. */

/** ASCII case-insensitive search for a '<'-led needle (e.g. '</title>'). */
function indexOfTagCI(html: string, needle: string, from: number): number {
  let i = html.indexOf('<', from);
  while (i !== -1) {
    if (i + needle.length > html.length) return -1;
    let matched = true;
    for (let j = 1; j < needle.length; j++) {
      const c = html.charCodeAt(i + j);
      const folded = c >= 65 && c <= 90 ? c + 32 : c;
      if (folded !== needle.charCodeAt(j)) { matched = false; break; }
    }
    if (matched) return i;
    i = html.indexOf('<', i + 1);
  }
  return -1;
}

function lastIndexOfTagCI(html: string, needle: string): number {
  let found = -1;
  let i = indexOfTagCI(html, needle, 0);
  while (i !== -1) {
    found = i;
    i = indexOfTagCI(html, needle, i + 1);
  }
  return found;
}

/** Remove HTML comments; an unterminated comment is left as-is. */
function stripComments(html: string): string {
  let result = '';
  let last = 0;
  for (;;) {
    const start = html.indexOf('<!--', last);
    if (start === -1) break;
    const end = html.indexOf('-->', start + 4);
    if (end === -1) break;
    result += html.slice(last, start) + ' ';
    last = end + 3;
  }
  return result + html.slice(last);
}

/**
 * Replace each `<...>` tag (at least one char inside, first '>' ends
 * it) with `replacement`. '<>' and a '<' with no later '>' stay literal,
 * matching the old /<[^>]+>/g behaviour without backtracking.
 */
function stripTags(html: string, replacement: string): string {
  const lastGt = html.lastIndexOf('>');
  if (lastGt === -1) return html;
  let result = '';
  let i = 0;
  for (;;) {
    const lt = html.indexOf('<', i);
    if (lt === -1 || lt > lastGt) return result + html.slice(i);
    if (html[lt + 1] === '>') {
      result += html.slice(i, lt + 2);
      i = lt + 2;
      continue;
    }
    const gt = html.indexOf('>', lt + 1);
    result += html.slice(i, lt) + replacement;
    i = gt + 1;
  }
}

/** Find `<tag ...>` (word boundary after the name) at or after `from`. */
function findOpenTag(html: string, tag: string, from: number): { index: number; end: number } | undefined {
  const needle = `<${tag}`;
  let i = indexOfTagCI(html, needle, from);
  while (i !== -1) {
    const after = html[i + needle.length];
    if (after === undefined || !/[A-Za-z0-9_]/.test(after)) {
      const gt = html.indexOf('>', i + needle.length);
      if (gt === -1) return undefined; // no '>' left: no later tag closes either
      return { index: i, end: gt + 1 };
    }
    i = indexOfTagCI(html, needle, i + 1);
  }
  return undefined;
}

/** Inner HTML of the first `<tag ...>...</tag>` at/after `from`, or undefined. */
function elementInner(html: string, tag: string, caseInsensitive: boolean, from = 0): string | undefined {
  const open = caseInsensitive
    ? findOpenTag(html, tag, from)
    : (() => {
        const index = html.indexOf(`<${tag}`, from);
        if (index === -1) return undefined;
        const gt = html.indexOf('>', index + tag.length + 1);
        return gt === -1 ? undefined : { index, end: gt + 1 };
      })();
  if (!open) return undefined;
  const closeNeedle = `</${tag}>`;
  const close = caseInsensitive ? indexOfTagCI(html, closeNeedle, open.end) : html.indexOf(closeNeedle, open.end);
  return close === -1 ? undefined : html.slice(open.end, close);
}

/** Remove dropped blocks with index scanning (no backtracking regexes). */
function dropBlocks(html: string): string {
  let out = stripComments(html);
  for (const tag of DROP_BLOCKS) {
    let result = '';
    let last = 0;
    for (;;) {
      const open = findOpenTag(out, tag, last);
      if (!open) break;
      const closeIdx = indexOfTagCI(out, `</${tag}`, open.end);
      result += out.slice(last, open.index) + ' ';
      if (closeIdx === -1) {
        last = out.length;
        break;
      }
      const closeEnd = out.indexOf('>', closeIdx);
      last = closeEnd === -1 ? out.length : closeEnd + 1;
    }
    result += out.slice(last);
    out = result;
  }
  return out;
}

/** Prefer <article>/<main> content when present (readability-lite). */
function mainContent(html: string): string {
  for (const tag of ['article', 'main']) {
    const open = findOpenTag(html, tag, 0);
    if (!open) continue;
    const closeIdx = lastIndexOfTagCI(html, `</${tag}`);
    if (closeIdx > open.index) {
      const inner = html.slice(open.end, closeIdx);
      if (stripTags(inner, '').trim().length >= 200) return inner;
    }
  }
  return html;
}

export function extractHtmlTitle(html: string): string | undefined {
  const inner = elementInner(html, 'title', true);
  if (inner === undefined) return undefined;
  const title = decodeHtmlEntities(stripTags(inner, ' ')).replace(/\s+/g, ' ').trim();
  return title || undefined;
}

/**
 * Resolve a link/image URL against the page, allowlisting http:/https:
 * only. Relative and protocol-relative URLs inherit the page scheme;
 * data:, javascript:, vbscript:, file: and every other scheme are
 * dropped (undefined) instead of being emitted into the markdown.
 * The URL parser normalizes away leading whitespace/control chars and
 * embedded tabs/newlines before the scheme check, so disguised
 * variants (e.g. " java\tscript:") cannot slip through.
 */
function safeResolvedUrl(raw: string, baseUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw, baseUrl);
  } catch {
    return undefined;
  }
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
}

function attr(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];
  return value === undefined ? undefined : decodeHtmlEntities(value);
}

/**
 * Convert HTML to markdown: headings, paragraphs, links (resolved
 * against baseUrl), images as alt text, lists, blockquotes, pre/code,
 * tables, emphasis. Streaming tokenizer — linear in input size.
 */
export function htmlToMarkdown(html: string, baseUrl: string): string {
  const body = mainContent(dropBlocks(html));
  const lines: string[] = [];
  let current = '';
  const linkStack: Array<{ href: string | undefined; start: number }> = [];
  let listDepth = 0;
  let orderedCounters: number[] = [];
  let inPre = false;
  let quoteDepth = 0;

  const flush = (): void => {
    const line = current.replace(/[ \t]+/g, ' ').trim();
    current = '';
    if (!line) return;
    lines.push(quoteDepth > 0 ? `${'> '.repeat(quoteDepth)}${line}` : line);
  };
  const blank = (): void => {
    flush();
    if (lines.length > 0 && lines[lines.length - 1] !== '') lines.push('');
  };
  const appendText = (raw: string): void => {
    const text = decodeHtmlEntities(raw);
    if (inPre) {
      current += text;
      return;
    }
    current += text.replace(/\s+/g, ' ');
  };

  let i = 0;
  while (i < body.length) {
    const lt = body.indexOf('<', i);
    if (lt === -1) {
      appendText(body.slice(i));
      break;
    }
    if (lt > i) appendText(body.slice(i, lt));
    const gt = body.indexOf('>', lt);
    if (gt === -1) break;
    const rawTag = body.slice(lt + 1, gt).trim();
    i = gt + 1;
    const closing = rawTag.startsWith('/');
    const nameMatch = /^\/?([a-zA-Z][a-zA-Z0-9-]*)/.exec(rawTag);
    if (!nameMatch) continue;
    const name = nameMatch[1]!.toLowerCase();

    if (inPre && name !== 'pre') continue; // strip inner tags, keep text
    switch (name) {
      case 'pre':
        if (closing) {
          const code = current.replace(/\n+$/, '');
          current = '';
          lines.push('```', ...code.split('\n'), '```', '');
          inPre = false;
        } else {
          blank();
          inPre = true;
        }
        break;
      case 'br':
        if (!closing) flush();
        break;
      case 'hr':
        if (!closing) { blank(); lines.push('---', ''); }
        break;
      case 'p':
      case 'div':
      case 'section':
      case 'article':
      case 'main':
      case 'figure':
      case 'figcaption':
        blank();
        break;
      case 'blockquote':
        blank();
        quoteDepth = closing ? Math.max(0, quoteDepth - 1) : quoteDepth + 1;
        break;
      case 'ul':
      case 'ol':
        if (closing) {
          listDepth = Math.max(0, listDepth - 1);
          orderedCounters.pop();
          if (listDepth === 0) blank();
        } else {
          flush();
          listDepth++;
          orderedCounters.push(0);
        }
        break;
      case 'li':
        if (!closing) {
          flush();
          const indent = '  '.repeat(Math.max(0, listDepth - 1));
          const counter = orderedCounters[orderedCounters.length - 1];
          // Ordered-ness is approximated by the counter stack depth only;
          // unordered markers are used unless a counter was advanced.
          current = `${indent}- `;
          void counter;
        }
        break;
      case 'a':
        if (closing) {
          const link = linkStack.pop();
          if (link?.href) {
            const abs = safeResolvedUrl(link.href, baseUrl);
            if (abs) {
              const text = current.slice(link.start).trim();
              current = text ? `${current.slice(0, link.start)}[${text}](${abs}) ` : `${current.slice(0, link.start)}${abs} `;
            } // disallowed scheme: keep link text only
          }
        } else {
          const href = attr(rawTag, 'href');
          linkStack.push({ href: href && !href.startsWith('#') ? href : undefined, start: current.length });
        }
        break;
      case 'img':
        if (!closing) {
          const alt = attr(rawTag, 'alt');
          const src = attr(rawTag, 'src');
          const abs = src ? safeResolvedUrl(src, baseUrl) : undefined;
          if (abs) {
            current += `![${alt ?? ''}](${abs}) `;
          } else if (alt) {
            current += `${alt} `; // disallowed/missing src: alt text only
          }
        }
        break;
      case 'strong':
      case 'b':
        current += '**';
        break;
      case 'em':
      case 'i':
        current += '*';
        break;
      case 'code':
        current += '`';
        break;
      case 'tr':
        if (closing) {
          const row = current.replace(/[ \t]+/g, ' ').trim();
          current = '';
          if (row) lines.push(row.startsWith('|') ? (row.endsWith('|') ? row : `${row} |`) : `| ${row} |`);
        }
        break;
      case 'td':
      case 'th':
        if (!closing) current += ' | ';
        break;
      default:
        if (/^h[1-6]$/.test(name)) {
          if (closing) {
            const level = Number(name[1]);
            const text = current.replace(/[ \t]+/g, ' ').trim();
            current = '';
            if (text) lines.push('', `${'#'.repeat(level)} ${text}`, '');
          } else {
            blank();
          }
        }
        break;
    }
  }
  flush();
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/* ------------------------------------------------------------------ */
/* Safe fetch (SSRF posture identical to fetch_url)                    */
/* ------------------------------------------------------------------ */

export type SafeFetchResult =
  | { ok: true; finalUrl: string; status: number; contentType: string | null; body: string; bytes?: Uint8Array }
  | { ok: false; status: 'denied' | 'error' | 'timeout'; reason: string; detail: string };

export type WebFetchOptions = {
  fetchImpl?: FetchUrlImpl;
  lookup?: FetchUrlLookup;
  allowHosts?: string[];
  timeoutMs?: number;
};

async function safeFetch(rawUrl: string, options: Required<Pick<WebFetchOptions, 'fetchImpl' | 'lookup' | 'allowHosts'>> & { signal: AbortSignal; accept?: string; binary?: boolean }): Promise<SafeFetchResult> {
  const target = validateFetchTarget(rawUrl);
  if ('reason' in target) return { ok: false, status: 'denied', reason: target.reason, detail: target.detail.replaceAll('fetch_url', 'web_fetch') };
  let current = target.url;
  for (let hop = 0; hop <= FETCH_URL_MAX_REDIRECTS; hop++) {
    let dns: { ok: true } | { reason: string; detail: string };
    try {
      dns = await checkFetchTargetDns(current, options.lookup, options.allowHosts, options.signal);
    } catch {
      return { ok: false, status: 'timeout', reason: 'timeout', detail: `web_fetch timed out resolving ${current.hostname}` };
    }
    if ('reason' in dns) return { ok: false, status: 'denied', reason: dns.reason, detail: dns.detail.replaceAll('fetch_url', 'web_fetch') };
    let response: FetchUrlResponse;
    try {
      response = await options.fetchImpl(current.href, {
        redirect: 'manual',
        signal: options.signal,
        headers: {
          'user-agent': 'Daedalus/1.0 (+web_fetch)',
          ...(options.accept ? { accept: options.accept } : {}),
        },
      });
    } catch (error) {
      if (options.signal.aborted || (error as Error)?.name === 'AbortError' || (error as Error)?.name === 'TimeoutError') {
        return { ok: false, status: 'timeout', reason: 'timeout', detail: `web_fetch timed out fetching ${current.href}` };
      }
      return { ok: false, status: 'error', reason: 'fetch_failed', detail: `web_fetch could not fetch ${current.href}: ${(error as Error)?.message ?? String(error)}` };
    }
    const location = response.headers.get('location');
    if (REDIRECT_STATUSES.has(response.status) && location) {
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        return { ok: false, status: 'error', reason: 'invalid_redirect', detail: `web_fetch: ${current.href} redirected to an invalid URL (${location})` };
      }
      const revalidated = validateFetchTarget(next.href);
      if ('reason' in revalidated) {
        return { ok: false, status: 'denied', reason: revalidated.reason, detail: `web_fetch: ${current.href} redirected to a refused target — ${revalidated.detail.replaceAll('fetch_url', 'web_fetch')}` };
      }
      if (hop === FETCH_URL_MAX_REDIRECTS) {
        return { ok: false, status: 'error', reason: 'too_many_redirects', detail: `web_fetch: too many redirects (>${FETCH_URL_MAX_REDIRECTS}) starting at ${rawUrl}` };
      }
      current = revalidated.url;
      continue;
    }
    const contentType = response.headers.get('content-type');
    if (options.binary && response.arrayBuffer) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > FETCH_URL_MAX_BODY_CHARS) {
        return { ok: false, status: 'error', reason: 'body_too_large', detail: `web_fetch: ${current.href} returned ${bytes.length} bytes, over the ${FETCH_URL_MAX_BODY_CHARS}-byte fetch limit` };
      }
      return { ok: true, finalUrl: current.href, status: response.status, contentType, body: '', bytes };
    }
    const body = await response.text();
    if (body.length > FETCH_URL_MAX_BODY_CHARS) {
      return { ok: false, status: 'error', reason: 'body_too_large', detail: `web_fetch: ${current.href} returned ${body.length} chars, over the ${FETCH_URL_MAX_BODY_CHARS}-char fetch limit — fetch a more specific page instead` };
    }
    return { ok: true, finalUrl: current.href, status: response.status, contentType, body };
  }
  return { ok: false, status: 'error', reason: 'too_many_redirects', detail: 'web_fetch: too many redirects' };
}

/* ------------------------------------------------------------------ */
/* Site handlers (free public APIs first)                              */
/* ------------------------------------------------------------------ */

type Handler = {
  name: string;
  match(url: URL): { apiUrl: string; accept?: string; render(body: string, url: URL): string } | undefined;
};

function jsonField(body: string): Record<string, unknown> {
  return JSON.parse(body) as Record<string, unknown>;
}
function str(value: unknown): string {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}
function xmlTag(xml: string, tag: string): string {
  const inner = elementInner(xml, tag, false);
  return inner === undefined ? '' : decodeHtmlEntities(stripTags(inner, ' ')).replace(/\s+/g, ' ').trim();
}

const HANDLERS: Handler[] = [
  {
    name: 'github',
    match(url) {
      if (url.hostname !== 'github.com') return undefined;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts.length < 2) return undefined;
      const [owner, repo] = parts as [string, string];
      const kind = parts[2];
      const num = parts[3];
      if ((kind === 'issues' || kind === 'pull') && num && /^\d+$/.test(num)) {
        return {
          apiUrl: `https://api.github.com/repos/${owner}/${repo}/${kind === 'pull' ? 'pulls' : 'issues'}/${num}`,
          accept: 'application/vnd.github+json',
          render(body) {
            const d = jsonField(body);
            const user = (d.user as Record<string, unknown> | undefined)?.login;
            return [
              `# ${str(d.title)} (${owner}/${repo}#${num})`,
              '',
              `- State: ${str(d.state)}${d.merged_at ? ' (merged)' : ''}`,
              `- Author: ${str(user)}`,
              `- Created: ${str(d.created_at)} · Updated: ${str(d.updated_at)}`,
              `- URL: ${str(d.html_url)}`,
              '',
              str(d.body) || '(no body)',
            ].join('\n');
          },
        };
      }
      if (parts.length === 2) {
        return {
          apiUrl: `https://api.github.com/repos/${owner}/${repo}`,
          accept: 'application/vnd.github+json',
          render(body) {
            const d = jsonField(body);
            const license = (d.license as Record<string, unknown> | null | undefined)?.spdx_id;
            return [
              `# ${str(d.full_name)}`,
              '',
              str(d.description) || '(no description)',
              '',
              `- Stars: ${str(d.stargazers_count)} · Forks: ${str(d.forks_count)} · Open issues: ${str(d.open_issues_count)}`,
              `- Language: ${str(d.language)} · License: ${str(license)}`,
              `- Default branch: ${str(d.default_branch)} · Pushed: ${str(d.pushed_at)}`,
              `- URL: ${str(d.html_url)}`,
            ].join('\n');
          },
        };
      }
      return undefined;
    },
  },
  {
    name: 'arxiv',
    match(url) {
      if (url.hostname !== 'arxiv.org' && url.hostname !== 'export.arxiv.org') return undefined;
      const match = /^\/(?:abs|pdf)\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?|[a-z-]+\/[0-9]{7})/.exec(url.pathname);
      if (!match) return undefined;
      const id = match[1]!.replace(/v\d+$/, '');
      return {
        apiUrl: `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`,
        render(body) {
          const entry = elementInner(body, 'entry', false) ?? body;
          const authors: string[] = [];
          for (let at = entry.indexOf('<author>'); at !== -1; at = entry.indexOf('<author>', at + 1)) {
            const nameAt = entry.indexOf('<name>', at + '<author>'.length);
            if (nameAt === -1 || entry.slice(at + '<author>'.length, nameAt).trim() !== '') continue;
            const name = elementInner(entry, 'name', false, nameAt);
            if (name !== undefined) authors.push(decodeHtmlEntities(name).trim());
          }
          return [
            `# ${xmlTag(entry, 'title')}`,
            '',
            `- arXiv: ${id}`,
            `- Authors: ${authors.join(', ')}`,
            `- Published: ${xmlTag(entry, 'published')} · Updated: ${xmlTag(entry, 'updated')}`,
            '',
            '## Abstract',
            '',
            xmlTag(entry, 'summary'),
          ].join('\n');
        },
      };
    },
  },
  {
    name: 'wikipedia',
    match(url) {
      const match = /^([a-z-]+)\.wikipedia\.org$/.exec(url.hostname);
      if (!match || !url.pathname.startsWith('/wiki/')) return undefined;
      const title = decodeURIComponent(url.pathname.slice('/wiki/'.length));
      if (!title || title.includes(':')) return undefined;
      return {
        apiUrl: `https://${match[1]}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title)}`,
        accept: 'application/json',
        render(body) {
          const d = jsonField(body);
          const page = ((d.content_urls as Record<string, unknown> | undefined)?.desktop as Record<string, unknown> | undefined)?.page;
          return [`# ${str(d.title)}`, '', str(d.extract), '', `- URL: ${str(page)}`].join('\n');
        },
      };
    },
  },
  {
    name: 'npm',
    match(url) {
      if (url.hostname !== 'www.npmjs.com' && url.hostname !== 'npmjs.com') return undefined;
      const match = /^\/package\/((?:@[^/]+\/)?[^/]+)/.exec(url.pathname);
      if (!match) return undefined;
      const name = decodeURIComponent(match[1]!);
      return {
        // /latest, not the full packument: popular packages' packuments
        // exceed the fetch body cap (react is >2 MB) and would always
        // fall back to the generic extractor.
        apiUrl: `https://registry.npmjs.org/${encodeURIComponent(name)}/latest`,
        accept: 'application/json',
        render(body) {
          const d = jsonField(body);
          return [
            `# ${str(d.name)}@${str(d.version)}`,
            '',
            str(d.description),
            '',
            `- License: ${str(d.license)}`,
            `- Homepage: ${str(d.homepage)}`,
            `- Repository: ${str((d.repository as Record<string, unknown> | undefined)?.url)}`,
            `- Dependencies: ${Object.keys((d.dependencies as Record<string, unknown> | undefined) ?? {}).join(', ') || '(none)'}`,
          ].join('\n');
        },
      };
    },
  },
  {
    name: 'hackernews',
    match(url) {
      if (url.hostname !== 'news.ycombinator.com' || url.pathname !== '/item') return undefined;
      const id = url.searchParams.get('id');
      if (!id || !/^\d+$/.test(id)) return undefined;
      return {
        apiUrl: `https://hn.algolia.com/api/v1/items/${id}`,
        accept: 'application/json',
        render(body) {
          const d = jsonField(body);
          const lines = [`# ${str(d.title) || 'Hacker News item'}`, '', `- Author: ${str(d.author)} · Points: ${str(d.points)}`, `- URL: ${str(d.url)}`, ''];
          if (d.text) lines.push(htmlToMarkdown(str(d.text), 'https://news.ycombinator.com/'), '');
          const walk = (children: unknown, depth: number): void => {
            if (!Array.isArray(children) || lines.length > 300) return;
            for (const child of children as Array<Record<string, unknown>>) {
              const text = htmlToMarkdown(str(child.text), 'https://news.ycombinator.com/').replace(/\n+/g, ' ');
              if (text) lines.push(`${'  '.repeat(depth)}- **${str(child.author)}**: ${text}`);
              walk(child.children, depth + 1);
            }
          };
          walk(d.children, 0);
          return lines.join('\n');
        },
      };
    },
  },
  {
    name: 'stackoverflow',
    match(url) {
      if (url.hostname !== 'stackoverflow.com') return undefined;
      const match = /^\/questions\/(\d+)/.exec(url.pathname);
      if (!match) return undefined;
      return {
        apiUrl: `https://api.stackexchange.com/2.3/questions/${match[1]}?site=stackoverflow&filter=withbody`,
        accept: 'application/json',
        render(body) {
          const item = ((jsonField(body).items as Array<Record<string, unknown>> | undefined) ?? [])[0];
          if (!item) return '(question not found)';
          return [
            `# ${decodeHtmlEntities(str(item.title))}`,
            '',
            `- Score: ${str(item.score)} · Answers: ${str(item.answer_count)} · Answered: ${str(item.is_answered)}`,
            `- Tags: ${((item.tags as string[] | undefined) ?? []).join(', ')}`,
            `- URL: ${str(item.link)}`,
            '',
            htmlToMarkdown(str(item.body), 'https://stackoverflow.com/'),
          ].join('\n');
        },
      };
    },
  },
  {
    name: 'pypi',
    match(url) {
      if (url.hostname !== 'pypi.org') return undefined;
      const match = /^\/project\/([^/]+)/.exec(url.pathname);
      if (!match) return undefined;
      const name = decodeURIComponent(match[1]!);
      return {
        apiUrl: `https://pypi.org/pypi/${encodeURIComponent(name)}/json`,
        accept: 'application/json',
        render(body) {
          const info = (jsonField(body).info ?? {}) as Record<string, unknown>;
          return [
            `# ${str(info.name)} ${str(info.version)}`,
            '',
            str(info.summary),
            '',
            `- License: ${str(info.license)}`,
            `- Requires Python: ${str(info.requires_python)}`,
            `- Home: ${str(info.home_page)} · Project: ${str(info.project_url)}`,
          ].join('\n');
        },
      };
    },
  },
  {
    name: 'crates',
    match(url) {
      if (url.hostname !== 'crates.io') return undefined;
      const match = /^\/crates\/([^/]+)/.exec(url.pathname);
      if (!match) return undefined;
      const name = decodeURIComponent(match[1]!);
      return {
        apiUrl: `https://crates.io/api/v1/crates/${encodeURIComponent(name)}`,
        accept: 'application/json',
        render(body) {
          const crate = (jsonField(body).crate ?? {}) as Record<string, unknown>;
          return [
            `# ${str(crate.name)} ${str(crate.max_version)}`,
            '',
            str(crate.description),
            '',
            `- Downloads: ${str(crate.downloads)} · License: ${str(crate.license)}`,
            `- Repository: ${str(crate.repository)} · Docs: ${str(crate.documentation)}`,
          ].join('\n');
        },
      };
    },
  },
];

export function matchSiteHandler(url: URL): { name: string; apiUrl: string; accept?: string; render(body: string, url: URL): string } | undefined {
  for (const handler of HANDLERS) {
    const matched = handler.match(url);
    if (matched) return { name: handler.name, ...matched };
  }
  return undefined;
}

/* ------------------------------------------------------------------ */
/* Tool                                                                */
/* ------------------------------------------------------------------ */

export function createWebFetchTool(options: WebFetchOptions = {}): ToolDefinition {
  const timeoutMs = options.timeoutMs ?? FETCH_URL_TIMEOUT_MS;
  const fetchImpl: FetchUrlImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  const lookup: FetchUrlLookup = options.lookup ?? ((h) => dnsLookup(h, { all: true }));
  const allowHosts = options.allowHosts ?? envAllowHosts();
  return {
    name: 'web_fetch',
    description: [
      'Fetch a public URL and return it as clean markdown (title, headings, links preserved, lists, code blocks, tables). Known sites (GitHub repo/issue/PR, arXiv, Wikipedia, npm, Hacker News, Stack Overflow, PyPI, crates.io) are read through their free public APIs for structured results; other pages go through a main-content extractor.',
      'HTTP/HTTPS only; private/loopback addresses and hostnames resolving to them are refused (SSRF guard), including redirect targets. JavaScript-rendered pages may come back thin — there is no browser behind this tool. Long output is truncated with a note; pass max_chars (up to 60000) or fetch a more specific page.',
    ].join(' '),
    mutating: false,
    timeoutMs: timeoutMs + 10_000,
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'Full http/https URL to fetch as markdown' },
        max_chars: { type: 'integer', minimum: 1000, maximum: WEB_FETCH_MAX_CHARS, description: `Output cap in chars (default ${WEB_FETCH_DEFAULT_MAX_CHARS})` },
      },
      additionalProperties: false,
    },
    async execute(args, context): Promise<ToolResult> {
      const a = args as { url?: unknown; max_chars?: unknown };
      if (typeof a.url !== 'string' || a.url.trim().length === 0) {
        return { call_id: '', status: 'error', output: 'web_fetch requires a string "url".', truncated: false, meta: { reason: 'invalid_arguments' } };
      }
      const raw = a.url.trim();
      const maxChars = typeof a.max_chars === 'number' && Number.isFinite(a.max_chars)
        ? Math.min(WEB_FETCH_MAX_CHARS, Math.max(1000, Math.floor(a.max_chars)))
        : WEB_FETCH_DEFAULT_MAX_CHARS;
      const validated = validateFetchTarget(raw);
      if ('reason' in validated) {
        return { call_id: '', status: 'denied', output: validated.detail.replaceAll('fetch_url', 'web_fetch'), truncated: false, meta: { reason: validated.reason } };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      const onHostAbort = (): void => controller.abort();
      context.signal?.addEventListener('abort', onHostAbort, { once: true });
      const base = { fetchImpl, lookup, allowHosts, signal: controller.signal };
      try {
        const handler = matchSiteHandler(validated.url);
        if (handler) {
          const api = await safeFetch(handler.apiUrl, { ...base, accept: handler.accept });
          if (api.ok && api.status >= 200 && api.status < 300) {
            let markdown: string;
            try {
              markdown = handler.render(api.body, validated.url);
            } catch {
              markdown = '';
            }
            if (markdown.trim()) {
              const capped = capFetchedText(markdown, maxChars);
              return {
                call_id: '',
                status: 'ok',
                output: `Fetched ${raw} via ${handler.name} handler:\n\n${capped.text}`,
                truncated: capped.truncated,
                meta: { url: raw, handler: handler.name, api_url: handler.apiUrl, chars: markdown.length, ...(capped.truncated ? { output_truncated: true } : {}) },
              };
            }
          }
          // Handler API failed (rate limit, not found, parse): fall
          // through to the generic extractor on the original URL.
        }
        const isPdf = validated.url.pathname.toLowerCase().endsWith('.pdf');
        const fetched = await safeFetch(raw, { ...base, binary: isPdf });
        if (!fetched.ok) {
          return { call_id: '', status: fetched.status, output: fetched.detail, truncated: false, meta: { reason: fetched.reason, url: raw } };
        }
        if (fetched.status < 200 || fetched.status >= 300) {
          return { call_id: '', status: 'error', output: `web_fetch: HTTP ${fetched.status} from ${fetched.finalUrl}. Check the URL, or search with web_search first.`, truncated: false, meta: { reason: 'http_status', url: raw, final_url: fetched.finalUrl, status: fetched.status } };
        }
        const type = (fetched.contentType ?? '').toLowerCase();
        let markdown: string;
        let title: string | undefined;
        if (isPdf || type.includes('application/pdf')) {
          const bytes = fetched.bytes ?? new TextEncoder().encode(fetched.body);
          try {
            const { parseSourceBytes } = await import('../../dokumen/parse.ts');
            const parsed = await parseSourceBytes(Buffer.from(bytes), '.pdf');
            markdown = parsed.text;
          } catch (error) {
            return { call_id: '', status: 'error', output: `web_fetch: could not extract text from PDF ${fetched.finalUrl}: ${(error as Error)?.message ?? String(error)}`, truncated: false, meta: { reason: 'pdf_parse_failed', url: raw } };
          }
        } else if (type.includes('html') || type.includes('xhtml') || (!type && /^\s*<(?:!doctype|html)/i.test(fetched.body))) {
          title = extractHtmlTitle(fetched.body);
          markdown = htmlToMarkdown(fetched.body, fetched.finalUrl);
          if (title && !markdown.startsWith('# ')) markdown = `# ${title}\n\n${markdown}`;
        } else if (type.includes('json')) {
          try {
            markdown = `\`\`\`json\n${JSON.stringify(JSON.parse(fetched.body), null, 2)}\n\`\`\``;
          } catch {
            markdown = fetched.body.trim();
          }
        } else if (type.startsWith('text/') || type.includes('xml') || type === '') {
          markdown = fetched.body.trim();
        } else {
          return { call_id: '', status: 'error', output: `web_fetch: ${fetched.finalUrl} returned ${fetched.contentType ?? 'an unknown type'}, which is not readable as markdown (HTML/text/markdown/JSON/PDF only).`, truncated: false, meta: { reason: 'unreadable_content_type', url: raw, final_url: fetched.finalUrl } };
        }
        if (!markdown.trim()) {
          return { call_id: '', status: 'error', output: `web_fetch: ${fetched.finalUrl} returned no readable content (the page may need JavaScript rendering, which web_fetch does not do).`, truncated: false, meta: { reason: 'empty_content', url: raw, final_url: fetched.finalUrl } };
        }
        const capped = capFetchedText(markdown, maxChars);
        return {
          call_id: '',
          status: 'ok',
          output: `Fetched ${fetched.finalUrl} (HTTP ${fetched.status}${fetched.contentType ? `, ${fetched.contentType.split(';')[0]}` : ''}):\n\n${capped.text}`,
          truncated: capped.truncated,
          meta: {
            url: raw,
            final_url: fetched.finalUrl,
            status: fetched.status,
            ...(title ? { title } : {}),
            ...(handler ? { handler_fallback: handler.name } : {}),
            chars: markdown.length,
            ...(capped.truncated ? { output_truncated: true } : {}),
          },
        };
      } finally {
        clearTimeout(timer);
        context.signal?.removeEventListener('abort', onHostAbort);
      }
    },
  };
}

export const webFetchTool: ToolDefinition = createWebFetchTool();
