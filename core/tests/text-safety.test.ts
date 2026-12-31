import { describe, expect, test } from 'vitest';
import {
  decodeHtmlEntitiesOnce,
  extractAnchorsByClass,
  hasBracketedPlaceholder,
  hostnameIs,
  htmlToPlainText,
  isPlausibleEmail,
  slugifyAscii,
  trimChars,
} from '../src/text-safety.ts';

describe('text-safety linear helpers (CodeQL security debt)', () => {
  test('entities decode exactly once, never double-unescaped', () => {
    expect(decodeHtmlEntitiesOnce('&amp;lt;script&amp;gt;')).toBe('&lt;script&gt;');
    expect(decodeHtmlEntitiesOnce('a &amp; b &lt; c &#65; &#x42; &unknown;')).toBe('a & b < c A B &unknown;');
  });

  test('script/style bodies are removed including spaced end tags', () => {
    const html = '<p>halo</p><script>alert(1)</script ><style>.x{}</style\t><p>dunia &amp;lt;</p>';
    expect(htmlToPlainText(html).replace(/\s+/g, ' ').trim()).toBe('halo dunia &lt;');
  });

  test('anchors are extracted by class without regex backtracking shapes', () => {
    const html = '<a class="result__a" href="https://example.test/?a=1&amp;b=2">Judul <b>satu</b></a>'
      + '<a href="/lain" class="x result__snippet">ringkas</a>';
    expect(extractAnchorsByClass(html, 'result__a')).toEqual([
      { href: 'https://example.test/?a=1&amp;b=2', innerHtml: 'Judul <b>satu</b>' },
    ]);
    expect(extractAnchorsByClass(html, 'result__snippet')[0]?.innerHtml).toBe('ringkas');
  });

  test('slug and trim helpers preserve prior behavior', () => {
    expect(slugifyAscii('  Héllo, Dunia!  ', 'x', { stripDiacritics: true })).toBe('hello-dunia');
    expect(slugifyAscii('---', 'deck')).toBe('deck');
    expect(trimChars('///a/b///', '/', 'end')).toBe('///a/b');
  });

  test('placeholder, email, and hostname checks use parsed structure', () => {
    expect(hasBracketedPlaceholder('isi [TODO] di sini')).toBe(true);
    expect(hasBracketedPlaceholder('array[0] valid')).toBe(true);
    expect(hasBracketedPlaceholder('tidak ada marker')).toBe(false);
    expect(isPlausibleEmail('a@b.co')).toBe(true);
    expect(isPlausibleEmail('a@@b.co')).toBe(false);
    expect(hostnameIs('https://api.elsevier.com/content', 'api.elsevier.com')).toBe(true);
    expect(hostnameIs('https://api.elsevier.com.evil.test/', 'api.elsevier.com')).toBe(false);
  });

  test('evil repeated inputs stay fast', () => {
    const cases: Array<() => unknown> = [
      () => htmlToPlainText('<script'.repeat(30_000)),
      () => htmlToPlainText('<a'.repeat(30_000)),
      () => extractAnchorsByClass('<a class="result__a" href="'.repeat(10_000), 'result__a'),
      () => decodeHtmlEntitiesOnce('&'.repeat(100_000)),
      () => slugifyAscii('-'.repeat(100_000), 'x'),
      () => hasBracketedPlaceholder('['.repeat(100_000)),
    ];
    for (const run of cases) {
      const started = performance.now();
      run();
      expect(performance.now() - started).toBeLessThan(2_000);
    }
  });
});
