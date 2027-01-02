import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import type { DocumentState } from '../src/dokumen/document.ts';
import { exportDocumentDocx } from '../src/dokumen/export-docx.ts';

/**
 * UAT A2 regression: the web report panel prints
 * `${result.recordCount} exported`, but the compose DOCX/PDF result
 * never carried recordCount — users saw "Export DOCX: undefined
 * exported". The result must report the section count it wrote.
 */
let root: string | undefined;
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

describe('exportDocumentDocx result (UAT A2)', () => {
  test('recordCount is the section count, never undefined', async () => {
    root = mkdtempSync(join(tmpdir(), 'daedalus-docx-'));
    const doc: DocumentState = {
      version: 1,
      id: 'doc-uat00001',
      kind: 'compose',
      title: 'UAT',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sources: [],
      records: [],
      sections: [
        { id: 's1', title: 'Pendahuluan', thesisPoints: [], citations: [], prose: 'Isi pendahuluan yang cukup panjang untuk diekspor.', status: 'drafted' },
        { id: 's2', title: 'Penutup', thesisPoints: [], citations: [], prose: 'Isi penutup yang cukup panjang untuk diekspor.', status: 'drafted' },
      ],
      styleOps: [],
      exports: [],
      citations: {},
    };
    const result = await exportDocumentDocx(root, doc);
    expect(result.recordCount).toBe(2);
    expect(result.heldBack).toBe(0);
    expect(doc.exports[0]?.recordCount).toBe(2);
  });
});
