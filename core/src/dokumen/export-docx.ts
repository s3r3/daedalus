import { runSandboxedCapture } from '../sandboxed-exec.ts';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AlignmentType,
  Document,
  FootnoteReferenceRun,
  HeadingLevel,
  Packer,
  Paragraph,
  TextRun,
} from 'docx';
import { documentPaths, type DocumentState } from './document.ts';
import { ensureConfinedDir, resolveConfinedPath, writeConfinedFile } from '../path-confinement.ts';

/**
 * Compose export: DOCX is the native render (heading styles, a table
 * of contents field Word/LibreOffice fills on open, citation footnotes)
 * built from the section tree in document.json; PDF is a secondary
 * render via LibreOffice headless when available (the Pratinjau Asli
 * stance: detect, never bundle). Claims in prose are only as strong as
 * their citations — the critic gate upstream, not this renderer,
 * enforces that.
 */

export type DocumentExportResult = {
  format: 'docx' | 'pdf';
  path: string;
  bytes: number;
  /** Sections written into the export (the web report panel prints this; it must never be undefined). */
  recordCount: number;
  heldBack: number;
};

function sectionParagraphs(doc: DocumentState): { body: Paragraph[]; footnotes: Record<number, { children: Paragraph[] }> } {
  const body: Paragraph[] = [];
  const footnotes: Record<number, { children: Paragraph[] }> = {};
  let footnoteSeq = 0;
  const idToFootnote = new Map<string, number>();

  const footnoteFor = (citationId: string): number => {
    const seen = idToFootnote.get(citationId);
    if (seen) return seen;
    footnoteSeq += 1;
    idToFootnote.set(citationId, footnoteSeq);
    const citation = doc.citations[citationId];
    const label = citation ? `${citation.title}${citation.url ? ` — ${citation.url}` : ''}` : citationId;
    footnotes[footnoteSeq] = { children: [new Paragraph({ children: [new TextRun({ text: label, size: 18 })] })] };
    return footnoteSeq;
  };

  body.push(
    new Paragraph({ alignment: AlignmentType.CENTER, children: [new TextRun({ text: doc.title, bold: true, size: 32 })] }),
    new Paragraph({ text: '' }),
  );
  // Table of contents field: Word/LibreOffice populate it on open/update.
  body.push(
    new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun({ text: 'Daftar Isi', bold: true })] }),
    new Paragraph({
      children: [
        new TextRun({ text: '[Klik kanan → Update Field untuk mengisi daftar isi]', italics: true, size: 18 }),
      ],
    }),
    new Paragraph({ text: '' }),
  );

  for (const section of doc.sections) {
    body.push(new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun({ text: section.title, bold: true })] }));
    const paragraphs = section.prose.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
    for (const text of paragraphs) {
      // Split [SRC-n] markers into footnote references.
      const runs: Array<TextRun | FootnoteReferenceRun> = [];
      const parts = text.split(/(\[SRC-\d+\])/g);
      for (const part of parts) {
        const marker = part.match(/^\[(SRC-\d+)\]$/);
        if (marker) runs.push(new FootnoteReferenceRun(footnoteFor(marker[1]!)));
        else if (part) runs.push(new TextRun({ text: part }));
      }
      body.push(new Paragraph({ children: runs.length > 0 ? runs : [new TextRun({ text })], spacing: { after: 160, line: 276 } }));
    }
  }
  return { body, footnotes };
}

/**
 * Compose the native DOCX bytes for this document state — the exact
 * file export writes, without writing it anywhere or recording an
 * export. The Pratinjau engine renders these bytes so the user sees
 * the would-be document without polluting the export history.
 */
export async function buildDocumentDocxBytes(doc: DocumentState): Promise<Buffer> {
  const { body, footnotes } = sectionParagraphs(doc);
  const file = new Document({
    creator: 'Daedalus DokumenEngine',
    title: doc.title,
    footnotes,
    sections: [{ children: body }],
  });
  return Packer.toBuffer(file);
}

export async function exportDocumentDocx(root: string, doc: DocumentState): Promise<DocumentExportResult> {
  documentPaths(root, doc.id);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `dokumen-${stamp}.docx`;
  const buffer = await buildDocumentDocxBytes(doc);
  await writeConfinedFile(root, `.daedalus/documents/${doc.id}/exports/${name}`, buffer);
  const flagged = doc.sections.filter((s) => s.status === 'critic-flagged').length;
  const result: DocumentExportResult = {
    format: 'docx',
    path: `.daedalus/documents/${doc.id}/exports/${name}`,
    bytes: buffer.length,
    recordCount: doc.sections.length,
    heldBack: flagged,
  };
  doc.exports.push({ format: 'docx', path: result.path, recordCount: doc.sections.length, heldBack: flagged, at: new Date().toISOString() });
  return result;
}

async function run(cmd: string, args: string[], workspaceRoot: string): Promise<void> {
  // Fase 1.5: LibreOffice conversion runs sandboxed; the exports dir
  // is the writable root (it holds the input docx and output pdf).
  const result = await runSandboxedCapture(cmd, args, { workspaceRoot, cwd: workspaceRoot, timeoutMs: 120_000 });
  if (result.code !== 0) throw new Error(`${cmd} exited with code ${result.code ?? 'unknown'}: ${result.stderr.slice(-300)}`);
}

export async function exportDocumentPdf(root: string, doc: DocumentState): Promise<DocumentExportResult> {
  const docx = await exportDocumentDocx(root, doc);
  const paths = documentPaths(root, doc.id);
  await ensureConfinedDir(root, join('.daedalus', 'documents', doc.id, 'exports'));
  const absDocx = await resolveConfinedPath(root, docx.path);
  try {
    await run('soffice', ['--headless', '--convert-to', 'pdf', '--outdir', paths.exportsDir, absDocx], paths.exportsDir);
  } catch {
    throw new Error('PDF render needs LibreOffice (soffice) on this machine — DOCX exported fine; install LibreOffice for PDF');
  }
  const pdfName = absDocx.split('/').pop()!.replace(/\.docx$/, '.pdf');
  const absPdf = join(paths.exportsDir, pdfName);
  // Validate the PDF is not blank/corrupt: check it exists and has reasonable size.
  // A blank single-page PDF from a failed LibreOffice conversion is typically < 5KB.
  try {
    const pdfStat = await stat(absPdf);
    if (pdfStat.size < 5000) {
      throw new Error(`PDF conversion produced a suspiciously small file (${pdfStat.size} bytes) — likely blank. DOCX is fine; check LibreOffice installation.`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('suspiciously small')) throw error;
    throw new Error(`PDF file not created at ${absPdf} — LibreOffice conversion may have failed silently. DOCX exported fine.`);
  }
  const result: DocumentExportResult = {
    format: 'pdf',
    path: `.daedalus/documents/${doc.id}/exports/${pdfName}`,
    bytes: 0,
    recordCount: doc.sections.length,
    heldBack: docx.heldBack,
  };
  doc.exports.push({ format: 'pdf', path: result.path, recordCount: doc.sections.length, heldBack: docx.heldBack, at: new Date().toISOString() });
  return result;
}
