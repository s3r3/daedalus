import { describe, expect, test } from 'vitest';
import { BUILTIN_TEMPLATES } from '../src/slides/builtin-templates.ts';
import { LAYOUTS, TEMPLATE_PAGE_LAYOUT } from '../src/slides/layouts.ts';
import { SLIDE_TEMPLATES } from '../src/slides/templates.ts';

// UAT G28 (one UI language = English): built-in template names/descriptions
// and layout sample defaults are user-facing, so they must not carry
// Indonesian marker words. Proper names in sample content are allowed.
const ID_MARKERS = /\b(yang|dan|dari|untuk|dengan|tidak|belum|sudah|atau|dalam|sebelum|setelah|tugas|hasil|kerja|pengguna|judul|contoh|poin|berkas|unggah|ekspor|impor|bawaan|halaman|minggu|bab|tema|tata|letak|desain|rapi|validator kepadatan)\b/i;

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => strings(v, out));
  return out;
}

describe('slide template language is English (G28)', () => {
  test('built-in template names and descriptions', () => {
    for (const t of BUILTIN_TEMPLATES) {
      expect(`${t.name} ${t.description}`, t.id).not.toMatch(ID_MARKERS);
    }
  });

  test('color/font template descriptions', () => {
    for (const t of SLIDE_TEMPLATES) {
      expect(`${t.name} ${t.description}`, t.id).not.toMatch(ID_MARKERS);
    }
  });

  test('layout labels and sample defaults', () => {
    for (const layout of [...LAYOUTS, TEMPLATE_PAGE_LAYOUT]) {
      for (const s of [layout.label, ...strings(layout.defaults)]) {
        expect(s, layout.id).not.toMatch(ID_MARKERS);
      }
    }
  });
});
