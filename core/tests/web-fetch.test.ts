import { describe, expect, test } from 'vitest';
import {
  classifyToolName,
  createWebFetchTool,
  evaluatePermission,
  extractHtmlTitle,
  htmlToMarkdown,
  isToolVisible,
  matchSiteHandler,
  type FetchUrlImpl,
  type FetchUrlLookup,
  type FetchUrlResponse,
  type ToolExecutionContext,
} from '../src/index.ts';

/**
 * web_fetch tests: handlers, extractor, SSRF and permission behaviour
 * are all driven through the injected fetchImpl/lookup seams — no test
 * touches the network.
 */

const CTX: ToolExecutionContext = { workspaceRoot: '/tmp/daedalus-webfetch-ws' };
const publicLookup: FetchUrlLookup = async () => [{ address: '93.184.216.34' }];

function stubResponse(status: number, body = '', headers: Record<string, string> = {}): FetchUrlResponse {
  const lowered = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    status,
    headers: { get: (name: string) => lowered.get(name.toLowerCase()) ?? null },
    text: async () => body,
  };
}

function tool(routes: Record<string, FetchUrlResponse>, lookup: FetchUrlLookup = publicLookup) {
  const calls: string[] = [];
  const fetchImpl: FetchUrlImpl = async (url) => {
    calls.push(url);
    const hit = routes[url];
    if (!hit) return stubResponse(404, 'not found', { 'content-type': 'text/plain' });
    return hit;
  };
  return { tool: createWebFetchTool({ fetchImpl, lookup }), calls };
}

describe('htmlToMarkdown', () => {
  test('headings, links resolved, lists, code, tables; nav/script dropped', () => {
    const html = `<html><head><title>T</title><script>evil()</script></head><body>
      <nav><a href="/menu">Menu</a></nav>
      <article><h1>Title &amp; Co</h1><p>See <a href="/docs/start">the docs</a> and <strong>bold</strong>.</p>
      <ul><li>one</li><li>two</li></ul>
      <pre>npm install
npm test</pre>
      <table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>
      <blockquote><p>quoted</p></blockquote></article>
      <footer>copyright</footer></body></html>`;
    const md = htmlToMarkdown(html, 'https://example.com/page');
    expect(md).toContain('# Title & Co');
    expect(md).toContain('[the docs](https://example.com/docs/start)');
    expect(md).toContain('**bold**');
    expect(md).toContain('- one');
    expect(md).toContain('```\nnpm install\nnpm test\n```');
    expect(md).toContain('| A | B |');
    expect(md).toContain('> quoted');
    expect(md).not.toContain('evil()');
    expect(md).not.toContain('Menu');
    expect(md).not.toContain('copyright');
  });

  test('only http/https (and relative) link and image URLs survive', () => {
    const html = `<p>
      <a href="https://ok.example/x">https</a>
      <a href="/relative">relative</a>
      <a href="//cdn.example/y">protocol-relative</a>
      <a href="javascript:alert(1)">js</a>
      <a href="JaVaScRiPt:alert(1)">js-case</a>
      <a href=" &#106;avascript:alert(1)">js-entity</a>
      <a href="data:text/html;base64,PHNjcmlwdD4=">data</a>
      <a href="vbscript:msgbox">vbs</a>
      <a href="file:///etc/passwd">file</a>
      <img alt="good" src="/img.png">
      <img alt="evil" src="data:image/svg+xml;base64,PHN2Zz4=">
      <img alt="evil2" src="javascript:alert(1)">
    </p>`;
    const md = htmlToMarkdown(html, 'https://example.com/page');
    expect(md).toContain('[https](https://ok.example/x)');
    expect(md).toContain('[relative](https://example.com/relative)');
    expect(md).toContain('[protocol-relative](https://cdn.example/y)');
    expect(md).toContain('![good](https://example.com/img.png)');
    for (const banned of ['javascript:', 'data:', 'vbscript:', 'file:']) {
      expect(md.toLowerCase(), banned).not.toContain(banned);
    }
    // Link text / alt text are kept when the URL is dropped.
    expect(md).toContain('js');
    expect(md).toContain('evil');
  });

  test('title extraction strips inner tags and entities', () => {
    expect(extractHtmlTitle('<html><head><TITLE lang="en">A <b>bold</b> &amp; title</TITLE></head>')).toBe('A bold & title');
    expect(extractHtmlTitle('<html><body>no title</body></html>')).toBeUndefined();
    expect(extractHtmlTitle('<title>unterminated')).toBeUndefined();
  });

  test('evil inputs complete fast (linear scanners, no ReDoS)', () => {
    const cases: Array<[string, () => unknown]> = [
      ['unterminated comments', () => htmlToMarkdown('<!--'.repeat(50_000), 'https://example.com/')],
      ['unterminated comment tail', () => htmlToMarkdown(`<p>hi</p><!--${'a'.repeat(500_000)}`, 'https://example.com/')],
      ['unterminated tags', () => htmlToMarkdown('<div '.repeat(50_000), 'https://example.com/')],
      ['angle brackets only', () => htmlToMarkdown(`<article>${'<'.repeat(200_000)}</article>`, 'https://example.com/')],
      ['unterminated title', () => extractHtmlTitle(`<title>${'a'.repeat(500_000)}`)],
      ['repeated title opens', () => extractHtmlTitle('<title'.repeat(50_000))],
      ['unterminated drop block', () => htmlToMarkdown(`<script>${'a'.repeat(500_000)}`, 'https://example.com/')],
    ];
    for (const [name, run] of cases) {
      const started = performance.now();
      run();
      expect(performance.now() - started, name).toBeLessThan(2_000);
    }
  });
});

describe('site handlers', () => {
  test('github repo via API', async () => {
    const { tool: t, calls } = tool({
      'https://api.github.com/repos/s3r3/daedalus': stubResponse(200, JSON.stringify({
        full_name: 's3r3/daedalus', description: 'Agentic framework', stargazers_count: 7,
        forks_count: 1, open_issues_count: 2, language: 'TypeScript',
        license: { spdx_id: 'MIT' }, default_branch: 'main', pushed_at: '2026-12-31',
        html_url: 'https://github.com/s3r3/daedalus',
      }), { 'content-type': 'application/json' }),
    });
    const result = await t.execute({ url: 'https://github.com/s3r3/daedalus' }, CTX);
    expect(result.status).toBe('ok');
    expect(result.output).toContain('# s3r3/daedalus');
    expect(result.output).toContain('Stars: 7');
    expect(result.meta?.handler).toBe('github');
    expect(calls).toEqual(['https://api.github.com/repos/s3r3/daedalus']);
  });

  test('github issue via API', async () => {
    const { tool: t } = tool({
      'https://api.github.com/repos/o/r/issues/42': stubResponse(200, JSON.stringify({
        title: 'Bug X', state: 'open', user: { login: 'farid' },
        created_at: '2026-01-01', updated_at: '2026-01-02',
        html_url: 'https://github.com/o/r/issues/42', body: 'It breaks.',
      }), { 'content-type': 'application/json' }),
    });
    const result = await t.execute({ url: 'https://github.com/o/r/issues/42' }, CTX);
    expect(result.output).toContain('# Bug X (o/r#42)');
    expect(result.output).toContain('It breaks.');
  });

  test('arxiv via export API', async () => {
    const atom = `<feed><entry><title>Attention Is All</title><summary>We propose.</summary><published>2017-06-12</published><updated>2017-12-06</updated><author><name>A. One</name></author><author><name>B. Two</name></author></entry></feed>`;
    const { tool: t } = tool({ 'https://export.arxiv.org/api/query?id_list=1706.03762': stubResponse(200, atom, { 'content-type': 'application/atom+xml' }) });
    const result = await t.execute({ url: 'https://arxiv.org/abs/1706.03762' }, CTX);
    expect(result.output).toContain('# Attention Is All');
    expect(result.output).toContain('A. One, B. Two');
    expect(result.output).toContain('We propose.');
  });

  test('wikipedia, npm, pypi, crates, stackoverflow, hackernews handlers render', async () => {
    const cases: Array<[string, Record<string, FetchUrlResponse>, string]> = [
      ['https://en.wikipedia.org/wiki/TypeScript',
        { 'https://en.wikipedia.org/api/rest_v1/page/summary/TypeScript': stubResponse(200, JSON.stringify({ title: 'TypeScript', extract: 'A language.', content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/TypeScript' } } }), { 'content-type': 'application/json' }) },
        '# TypeScript'],
      ['https://www.npmjs.com/package/react',
        { 'https://registry.npmjs.org/react/latest': stubResponse(200, JSON.stringify({ name: 'react', version: '19.0.0', description: 'UI lib', license: 'MIT', dependencies: {} }), { 'content-type': 'application/json' }) },
        '# react@19.0.0'],
      ['https://pypi.org/project/requests/',
        { 'https://pypi.org/pypi/requests/json': stubResponse(200, JSON.stringify({ info: { name: 'requests', version: '2.32.0', summary: 'HTTP for humans', license: 'Apache-2.0', requires_python: '>=3.8' } }), { 'content-type': 'application/json' }) },
        '# requests 2.32.0'],
      ['https://crates.io/crates/serde',
        { 'https://crates.io/api/v1/crates/serde': stubResponse(200, JSON.stringify({ crate: { name: 'serde', max_version: '1.0.0', description: 'Serialization', downloads: 100, license: 'MIT' } }), { 'content-type': 'application/json' }) },
        '# serde 1.0.0'],
      ['https://stackoverflow.com/questions/123/how',
        { 'https://api.stackexchange.com/2.3/questions/123?site=stackoverflow&filter=withbody': stubResponse(200, JSON.stringify({ items: [{ title: 'How &amp; why', score: 5, answer_count: 2, is_answered: true, tags: ['ts'], link: 'https://stackoverflow.com/questions/123', body: '<p>Body <code>x</code></p>' }] }), { 'content-type': 'application/json' }) },
        '# How & why'],
      ['https://news.ycombinator.com/item?id=999',
        { 'https://hn.algolia.com/api/v1/items/999': stubResponse(200, JSON.stringify({ title: 'Show HN', author: 'pg', points: 10, url: 'https://example.com', children: [{ author: 'a', text: 'nice', children: [] }] }), { 'content-type': 'application/json' }) },
        '# Show HN'],
    ];
    for (const [url, routes, needle] of cases) {
      const { tool: t } = tool(routes);
      const result = await t.execute({ url }, CTX);
      expect(result.status, url).toBe('ok');
      expect(result.output, url).toContain(needle);
    }
  });

  test('handler API failure falls back to generic extractor', async () => {
    const { tool: t } = tool({
      'https://github.com/o/r': stubResponse(200, '<html><head><title>Repo Page</title></head><body><main><h1>Repo</h1><p>Generic content here, long enough to matter for the extractor fallback path in this test case.</p></main></body></html>', { 'content-type': 'text/html' }),
    });
    const result = await t.execute({ url: 'https://github.com/o/r' }, CTX);
    expect(result.status).toBe('ok');
    expect(result.output).toContain('Generic content');
    expect(result.meta?.handler_fallback).toBe('github');
  });

  test('matchSiteHandler returns undefined for generic URLs', () => {
    expect(matchSiteHandler(new URL('https://example.com/docs'))).toBeUndefined();
  });
});

describe('generic fetch', () => {
  test('html page becomes markdown with title', async () => {
    const { tool: t } = tool({
      'https://example.com/docs': stubResponse(200, '<html><head><title>Docs</title></head><body><main><h2>Install</h2><p>Run it.</p></main></body></html>', { 'content-type': 'text/html; charset=utf-8' }),
    });
    const result = await t.execute({ url: 'https://example.com/docs' }, CTX);
    expect(result.status).toBe('ok');
    expect(result.output).toContain('# Docs');
    expect(result.output).toContain('## Install');
    expect(result.meta?.title).toBe('Docs');
  });

  test('json pretty-printed, truncation honoured', async () => {
    const { tool: t } = tool({
      'https://example.com/data.json': stubResponse(200, JSON.stringify({ a: 'x'.repeat(5000) }), { 'content-type': 'application/json' }),
    });
    const result = await t.execute({ url: 'https://example.com/data.json', max_chars: 1000 }, CTX);
    expect(result.status).toBe('ok');
    expect(result.output).toContain('```json');
    expect(result.truncated).toBe(true);
  });
});

describe('SSRF guard', () => {
  test('localhost, metadata IP, private ranges denied before any fetch', async () => {
    for (const url of ['http://localhost/admin', 'http://169.254.169.254/latest/meta-data/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://[::1]/', 'http://127.1/']) {
      const { tool: t, calls } = tool({});
      const result = await t.execute({ url }, CTX);
      expect(result.status, url).toBe('denied');
      expect(calls, url).toEqual([]);
    }
  });

  test('hostname resolving to private address denied (rebinding)', async () => {
    const lookup: FetchUrlLookup = async () => [{ address: '10.1.2.3' }];
    const { tool: t, calls } = tool({}, lookup);
    const result = await t.execute({ url: 'https://evil.example.com/' }, CTX);
    expect(result.status).toBe('denied');
    expect(calls).toEqual([]);
  });

  test('redirect to private target denied', async () => {
    const { tool: t } = tool({
      'https://example.com/go': stubResponse(302, '', { location: 'http://169.254.169.254/' }),
    });
    const result = await t.execute({ url: 'https://example.com/go' }, CTX);
    expect(result.status).toBe('denied');
  });
});

describe('permission integration', () => {
  test('web_fetch is read-class, visible in every mode', () => {
    expect(classifyToolName('web_fetch')).toBe('read');
    for (const mode of ['ask', 'manual', 'auto', 'plan'] as const) {
      expect(isToolVisible(mode, 'web_fetch'), mode).toBe(true);
    }
  });

  test('domain rule escalates to ask with domain on the card', () => {
    const evaluation = evaluatePermission({
      tool: 'web_fetch',
      args: { url: 'https://docs.example.com/install' },
      mode: 'auto',
      autoApprove: true,
      userRules: { deny: [], ask: [{ tool: 'web_fetch', domain: '*.example.com' }], allow: [] },
    });
    expect(evaluation.decision).toBe('ask');
    expect(evaluation.details.domain).toBe('docs.example.com');
  });

  test('domain deny rule wins in auto', () => {
    const evaluation = evaluatePermission({
      tool: 'web_fetch',
      args: { url: 'https://evil.example.com/' },
      mode: 'auto',
      autoApprove: true,
      userRules: { deny: [{ domain: 'evil.example.com' }], ask: [], allow: [] },
    });
    expect(evaluation.decision).toBe('deny');
  });
});
