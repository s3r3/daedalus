import type { ChatOptions, LLMProvider } from '../providers/llm/types.ts';
import { TokenBudgetExhaustedError, isTokenBudgetExhausted } from '../contracts.ts';
import type { TokenBudget } from '../contracts.ts';
import type { DocumentState, DokumenSubMode, ParsedSource, SourceInfo } from './document.ts';
import {
  appendAudit,
  listSavedSchemas,
  archiveActiveDocument,
  createActiveDocument,
  ingestSourceFile,
  newSectionId,
  readActiveDocument,
  readParsedBlocks,
  sourceFilePath,
  writeDocument,
  writeParsedBlocks,
} from './store.ts';
import { pageChunks, parseSourceFile } from './parse.ts';
import {
  classifyStage,
  criticStage,
  draftSectionStage,
  extractSourceStage,
  proposeOutlineStage,
  proposeSchemaStage,
  type CitationMaterial,
} from './pipeline.ts';
import { decisionCounts } from './validate.ts';
import { inspectDocxStyles, parseStyleInstruction, proposeStyleOps, applyStyleOps } from './style-ops.ts';
import { DokumenWebTools, type SearchHit } from './web.ts';
import { resolveConfinedPath } from '../path-confinement.ts';

export type { DokumenSubMode } from './document.ts';

/** The one helper inherited from the house: ask the user a question with options, answer as text. */
export type DokumenAskUser = (question: string, options: string[]) => Promise<string>;

export type DokumenRunEvent =
  | { type: 'stage'; docId: string; stage: string }
  | { type: 'model-request-started'; model: string }
  | { type: 'model-request-finished'; model: string; inputTokens?: number; outputTokens?: number }
  | { type: 'file-changed'; docId: string; path: string }
  | { type: 'report'; docId: string; summary: string };

export type DokumenEngineOptions = {
  signal?: AbortSignal;
  onEvent?: (event: DokumenRunEvent) => void;
  /** Mirrors the plan-step heartbeat (SlideEngine's setStage). */
  setStage?: (label: string) => void;
  /**
   * Inherited ask_user seam — the ONLY helper Dokumen shares with the
   * coding domain (constitution). Used when a saved schema matches the
   * document kind: the user picks reuse-vs-fresh in the chat card.
   */
  askUser?: DokumenAskUser;
  webTools?: DokumenWebTools;
  /**
   * Domain-effective model options (temperature / reasoning effort /
   * prompt caching) merged into every engine model call — per-call
   * values win, these fill the gaps.
   */
  chatOptions?: ChatOptions;
  /**
   * Hard token budget for the run: checked before every model call
   * and fed the provider-reported usage after; exhaustion ends the
   * run through the normal partial-completion path.
   */
  tokenBudget?: TokenBudget;
  /**
   * Cooperative pause (Dae Captain pill ⏸): awaited at stage
   * boundaries; suspends until the pause marker is cleared. Wired by
   * the TaskRunner to the task's TaskStore.
   */
  waitWhilePaused?: () => Promise<void>;
};

export type DokumenRunOptions = {
  subMode: DokumenSubMode;
  /** Absolute (or workspace-relative) source paths to ingest for this run. */
  sources?: string[];
  /** DOCX to re-layout (compose sub-mode); the instruction is the prompt. */
  docxPath?: string;
};

type StagedGate = {
  kind: 'schema' | 'outline' | 'style';
  docId: string;
  resolve: () => void;
  reject: (error: Error) => void;
};

/**
 * DokumenEngine — the third fully separate Daedalus domain engine
 * (design decision 1). It never touches Coding's AgentLoop, tool
 * registry, permission gate, or autonomy modes, and never Slide's
 * engine; Slide is only a design-level template. The single shared
 * helper is `ask_user`, inherited exactly as Slide inherits it, and the
 * single shared concept is staged review: schema (Ekstrak), outline
 * (Susun), and style changes are staged in the panel and released by a
 * button — never by a chat question card.
 *
 * `document.json` is the source of truth; the model is called only in
 * narrow schema-bound stages (classify, propose schema, extract,
 * draft, critic) whose output is validated by code. Validation,
 * arithmetic reconciliation, and style rewriting are deterministic.
 */
export class DokumenEngine {
  readonly #provider: LLMProvider;
  readonly #options: DokumenEngineOptions;
  readonly #abort = new AbortController();
  readonly #web: DokumenWebTools;
  #staged: StagedGate | undefined;
  #stagedRelease: 'release' | 'abandon' | undefined;
  #workspaceRoot = '';

  /** Workspace this engine is running in (the runtime's seam key). */
  get workspaceRoot(): string {
    return this.#workspaceRoot;
  }

  constructor(provider: LLMProvider, options: DokumenEngineOptions = {}) {
    this.#provider = this.#observingProvider(provider);
    this.#options = options;
    this.#web = options.webTools ?? new DokumenWebTools();
    options.signal?.addEventListener('abort', () => this.#abort.abort(), { once: true });
  }

  get signal(): AbortSignal {
    return this.#abort.signal;
  }

  /** Called by the runtime when the process must stop: abort in-flight work and free the gate. */
  stop(detail = 'dokumen task stopped'): void {
    this.#abort.abort();
    const staged = this.#staged;
    this.#staged = undefined;
    this.#stagedRelease = undefined;
    staged?.reject(new Error(detail));
  }

  /**
   * Settle the staged schema/outline/style gate as APPROVED (the panel's release button).
   * True when the release was accepted: either a waiting gate was settled, or no gate
   * exists yet and the release is recorded for the imminent gate (#stageGate settles
   * immediately on arrival). The second case matters because the panel polls
   * document.json: a release can land in the gap between "unapproved schema on disk"
   * and "gate installed", and reporting it as rejected (the old false) made callers
   * treat an accepted release as "no staged run" — a race that failed CI runs
   * intermittently.
   */
  releaseStaged(): boolean {
    const staged = this.#staged;
    if (!staged) {
      this.#stagedRelease = 'release';
      return true;
    }
    this.#staged = undefined;
    staged.resolve();
    return true;
  }

  /** Settle the staged gate as ABANDONED (new chat / superseding task). */
  abandonStaged(): boolean {
    const staged = this.#staged;
    if (!staged) {
      this.#stagedRelease = 'abandon';
      return false;
    }
    this.#staged = undefined;
    staged.reject(new Error('staged review abandoned'));
    return true;
  }

  async run(root: string, prompt: string, run: DokumenRunOptions): Promise<string> {
    this.#workspaceRoot = root;
    const doc = await this.#ensureDocument(root, run.subMode === 'ekstrak' ? 'extract' : 'compose', prompt);
    try {
      if (run.subMode === 'ekstrak') return await this.#runExtract(root, doc, prompt, run);
      if (run.docxPath) return await this.#runRelayout(root, doc, prompt, run.docxPath);
      return await this.#runCompose(root, doc, prompt);
    } catch (error) {
      // Token budget exhausted: the normal partial-completion path —
      // document.json already holds every finished unit of work, so the
      // run closes with honest evidence instead of failing.
      if (isTokenBudgetExhausted(error)) {
        return this.#report(doc, `${error.message} Progress so far is saved in document.json — send a follow-up prompt to continue.`);
      }
      throw error;
    }
  }

  /* ------------------------------------------------------------ extract */

  async #runExtract(root: string, doc: DocumentState, prompt: string, run: DokumenRunOptions): Promise<string> {
    await this.#waitIfPaused();
    this.#stage(doc, 'Preparing the document');

    // Ingest: copy bytes in, hash for dedupe (an already-present file
    // is pointed at the existing source, never duplicated).
    for (const sourcePath of run.sources ?? []) {
      const abs = await resolveConfinedPath(root, sourcePath);
      const { source, added } = await ingestSourceFile(root, doc, abs, sourcePath);
      await appendAudit(root, doc.id, { action: 'ingest', detail: added ? `source ingested: ${source.filename}` : `duplicate detected (same sha256): ${source.filename}` });
      await writeDocument(root, doc);
      this.#emitFileChanged(doc);
    }

    // Parse every source that has no blocks yet (native, always).
    for (const source of doc.sources) {
      const cached = await readParsedBlocks(root, doc.id, source.id);
      if (cached || source.status === 'parsed') continue;
      try {
        const parsed = await parseSourceFile(sourceFilePath(root, doc.id, source.filename));
        await writeParsedBlocks(root, doc.id, source.id, parsed);
        source.pages = parsed.pages;
        source.parseMode = 'native';
        source.status = 'parsed';
        await writeDocument(root, doc);
        await appendAudit(root, doc.id, { action: 'parse', sourceId: source.id, detail: `${source.filename}: ${parsed.pages} pages, ${parsed.blocks.length} text blocks (native)` });
      } catch (error) {
        source.status = 'failed';
        source.error = error instanceof Error ? error.message : String(error);
        await writeDocument(root, doc);
        await appendAudit(root, doc.id, { action: 'parse-failed', sourceId: source.id, detail: source.error });
      }
      this.#emitFileChanged(doc);
    }

    const parsedSources = doc.sources.filter((s) => s.status === 'parsed');
    if (parsedSources.length === 0) {
      return this.#report(doc, 'Warning: extraction produced nothing — no readable sources. Add PDF, DOCX, EML, TXT, or MD files and run again, or switch to Compose if you meant to write a document.');
    }

    // Classify the first source (cheap seat), then the schema gate.
    const first = parsedSources[0]!;
    const firstParsed = await this.#parsedOf(root, doc, first);

    if (!doc.schema) {
      this.#stage(doc, 'Classifying the document');
      first.docType = first.docType ?? (await classifyStage(this.#provider, firstParsed, this.signal).catch(() => 'dokumen'));
      await writeDocument(root, doc);

      // A saved schema for this kind? ask_user decides reuse vs fresh
      // (the one inherited helper). Without ask_user: reuse silently.
      const saved = (await listSavedSchemas(root)).find((s) => s.docType === first.docType && s.schema.fields.length > 0);
      let reuse = false;
      if (saved) {
        if (this.#options.askUser) {
          const answer = await this.#options.askUser(
            `A saved schema already exists for "${first.docType}" documents (${saved.schema.fields.map((f) => f.name).join(', ')}). Use that schema or propose a new schema from this example?`,
            ['Use the saved schema', 'Propose a new one'],
            ).catch(() => '');
          reuse = /saved/i.test(answer);
        } else {
          reuse = true;
        }
      }
      if (saved && reuse) {
        doc.schema = { ...saved.schema, approved: true };
        await appendAudit(root, doc.id, { action: 'schema-reused', detail: `saved schema "${first.docType}" used` });
        await writeDocument(root, doc);
      } else {
        this.#stage(doc, 'Proposing a schema');
        const fields = await proposeSchemaStage(this.#provider, firstParsed, first.docType ?? 'dokumen', prompt, this.signal);
        doc.schema = { version: 1, fields, extractionTarget: 'per_doc', approved: false };
        await writeDocument(root, doc);
        await appendAudit(root, doc.id, { action: 'schema-proposed', detail: `${fields.length} fields proposed: ${fields.map((f) => f.name).join(', ')}` });
        this.#emitFileChanged(doc);
      }
    }

    if (doc.schema && !doc.schema.approved) {
      this.#stage(doc, 'Waiting for schema approval');
      try {
        await this.#stageGate(doc, 'schema');
      } catch {
        return this.#report(doc, 'The schema proposal was cancelled before approval. No data was extracted.');
      }
      doc = (await readActiveDocument(root)) ?? doc;
      doc.schema = { ...doc.schema!, approved: true };
      await appendAudit(root, doc.id, { action: 'schema-approved', detail: 'schema approved from the Schema panel (Extract button)' });
      await writeDocument(root, doc);
      this.#emitFileChanged(doc);
    }

    // Extract + validate per source (records replaced per source).
    this.#stage(doc, 'Extracting data');
    const schema = doc.schema!;
    let extracted = 0;
    for (const source of parsedSources) {
      const parsed = await this.#parsedOf(root, doc, source);
      const records = await extractSourceStage(this.#provider, parsed, schema, source.id, this.signal);
      doc.records = doc.records.filter((r) => r.sourceId !== source.id).concat(records);
      extracted += records.length;
      await appendAudit(root, doc.id, { action: 'extract', sourceId: source.id, detail: `${records.length} records extracted from ${source.filename}` });
      await writeDocument(root, doc);
      this.#emitFileChanged(doc);
    }

    const counts = decisionCounts(doc.records);
    return this.#report(
      doc,
      [
        extracted === 0
          ? `Warning: extraction finished over ${parsedSources.length} source(s) with 0 records — nothing was extracted. Check that the sources contain the schema fields, or switch to Compose if you meant to write a document.`
          : `Extraction finished over ${parsedSources.length} source(s): ${extracted} records.`,
        `Deterministic decisions: ${counts.autoClear} auto-cleared, ${counts.flag} flagged, ${counts.escalate} escalated.`,
        counts.heldBack > 0
          ? `${counts.heldBack} records are held back from export until reviewed/corrected on the canvas. See the notes in the Report panel.`
          : 'All records are verified and ready to export (JSON/CSV/XLSX from the Report panel).',
      ].join(' '),
    );
  }

  /* ------------------------------------------------------------ compose */

  async #runCompose(root: string, doc: DocumentState, prompt: string): Promise<string> {
    await this.#waitIfPaused();
    this.#stage(doc, 'Building the outline');
    if (doc.sections.length === 0) {
      doc = (await readActiveDocument(root)) ?? doc;
      const summaries: string[] = [];
      for (const source of doc.sources.filter((s) => s.status === 'parsed')) {
        const parsed = await this.#parsedOf(root, doc, source);
        summaries.push(`Sumber "${source.filename}" (${source.docType ?? 'dokumen'}): ${parsed.text.slice(0, 400)}`);
      }
      const outline = await proposeOutlineStage(this.#provider, prompt, summaries, this.signal);
      doc.sections = outline.map((item) => ({
        id: newSectionId(),
        title: item.title,
        thesisPoints: item.thesisPoints,
        prose: '',
        citations: [],
        status: 'staged' as const,
      }));
      doc.title = doc.title || prompt.slice(0, 80) || doc.title;
      await writeDocument(root, doc);
      await appendAudit(root, doc.id, { action: 'outline-proposed', detail: `${outline.length} sections proposed: ${outline.map((o) => o.title).join(' | ')}` });
      this.#emitFileChanged(doc);
    }

    // RESUME (no-resume flaw fix, 2026-10-11): a run stopped mid-write
    // leaves drafted/critic-flagged sections next to staged ones. That
    // outline was already approved by the earlier run, so it is NEVER
    // re-proposed here (re-proposing would discard written prose) and
    // never waits at the gate again — the run continues straight into
    // writing the remaining staged sections. Written sections
    // (drafted or critic-flagged, both carry prose) are skipped below
    // and keep their prose byte-identical: re-running is idempotent,
    // it never duplicates or clobbers.
    const resuming = doc.sections.some((s) => s.status === 'drafted' || s.status === 'critic-flagged');
    const keptBefore = doc.sections.filter((s) => s.status !== 'staged').length;
    if (!resuming) {
      this.#stage(doc, 'Waiting for outline approval');
      try {
        await this.#stageGate(doc, 'outline');
      } catch {
        return this.#report(doc, 'The outline was cancelled before approval. No sections were written yet.');
      }
      doc = (await readActiveDocument(root)) ?? doc;
    } else {
      doc = (await readActiveDocument(root)) ?? doc;
      const remaining = doc.sections.filter((s) => s.status === 'staged').length;
      await appendAudit(root, doc.id, {
        action: 'resume',
        detail: `resuming writing: ${remaining} of ${doc.sections.length} sections remain; ${keptBefore} already-written sections are kept without rewriting`,
      });
      this.#emitFileChanged(doc);
    }

    // Write each section: web-gathered, cited, critic-gated (cap 3).
    // Research is accounted per run: how many EXTERNAL pages were
    // actually read, and whether search ever failed — never silently
    // swallowed into an apparent success (the live-run lesson: 0/9
    // sections written while the task reported plain success).
    let citationSeq = Object.keys(doc.citations).length;
    const flagged: string[] = [];
    let written = 0;
    let wordTotal = 0;
    const externalReadUrls = new Set<string>();
    let researchError: string | null = null;
    for (const section of doc.sections) {
      if (this.signal.aborted) throw new Error('dokumen task stopped');
      // Resume idempotency: a section that already carries prose
      // ('drafted', or 'critic-flagged' which keeps its last draft) is
      // never re-drafted — Lanjutkan writes only the remaining staged
      // sections, so re-running never duplicates or clobbers.
      if (section.status !== 'staged') continue;
      await this.#waitIfPaused();
      this.#stage(doc, `Writing section "${section.title}"`);
      const materials: CitationMaterial[] = [];

      // Workspace sources are citable material too.
      for (const source of doc.sources.filter((s) => s.status === 'parsed').slice(0, 2)) {
        const parsed = await this.#parsedOf(root, doc, source);
        citationSeq += 1;
        const id = `SRC-${citationSeq}`;
        doc.citations[id] = { id, title: source.filename };
        materials.push({ id, title: source.filename, text: pageChunks(parsed).map((c) => c.text).join('\n').slice(0, 6000) });
      }

      // The engine's own web tools (never the shell): search, then fetch.
      let hits: SearchHit[] = [];
      try {
        hits = await this.#web.webSearch(`${section.title} ${doc.title}`.slice(0, 120), 3, this.signal);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        researchError ??= detail;
        await appendAudit(root, doc.id, { action: 'web-search-failed', detail: `"${section.title}": ${detail}` });
      }
      await appendAudit(root, doc.id, { action: 'web-search', detail: `"${section.title}" → ${hits.length} hasil` });
      for (const hit of hits.slice(0, 2)) {
        let page: Awaited<ReturnType<DokumenWebTools['fetchUrl']>> | null = null;
        try {
          page = await this.#web.fetchUrl(hit.url, this.signal);
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          researchError ??= detail;
          await appendAudit(root, doc.id, { action: 'web-fetch-failed', detail: `${hit.url}: ${detail}` });
        }
        if (!page) continue;
        externalReadUrls.add(page.url);
        citationSeq += 1;
        const id = `SRC-${citationSeq}`;
        doc.citations[id] = { id, title: page.title || hit.title, url: page.url };
        materials.push({ id, title: page.title || hit.title, text: page.text });
        await appendAudit(root, doc.id, { action: 'web-fetch', detail: `${page.url} dibaca sebagai ${id}` });
      }
      await writeDocument(root, doc);

      let accepted: { prose: string; citations: string[] } | null = null;
      let lastDraft: { prose: string; citations: string[] } | null = null;
      let lastIssues: string[] = [];
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const draft = await draftSectionStage(this.#provider, {
          title: section.title,
          thesisPoints: section.thesisPoints,
          goal: doc.title,
          materials,
          ...(attempt > 1 ? { repairIssues: lastIssues } : {}),
        }, this.signal);
        lastDraft = draft;
        const verdict = await criticStage(this.#provider, { title: section.title, prose: draft.prose, citations: draft.citations, materials }, this.signal);
        if (verdict.ok) {
          accepted = draft;
          break;
        }
        lastIssues = verdict.issues;
        await appendAudit(root, doc.id, { action: 'critic-reject', detail: `section "${section.title}" attempt ${attempt}: ${verdict.issues.join('; ')}` });
      }
      // A fully-rejected section keeps its LAST draft + the critic's final
      // issues: the flag must show WHAT was written and WHY it was flagged,
      // never an empty "not written yet" state over real prose.
      section.prose = accepted?.prose ?? lastDraft?.prose ?? section.prose;
      const finalDraft = accepted ?? lastDraft;
      section.citations = finalDraft ? finalDraft.citations.filter((id) => doc.citations[id] !== undefined) : [];
      section.status = accepted ? 'drafted' : 'critic-flagged';
      section.criticIssues = accepted ? undefined : [...lastIssues];
      if (accepted) written += 1;
      else flagged.push(section.title);
      wordTotal += section.prose.split(/\s+/).filter(Boolean).length;
      await writeDocument(root, doc);
      this.#emitFileChanged(doc);
    }

    const externalRead = externalReadUrls.size;
    const citationFree = externalRead === 0 && written > 0 && doc.sections.filter((s) => s.status === 'drafted').every((s) => s.citations.length === 0);
    await appendAudit(root, doc.id, {
      action: 'research',
      detail: `web research: ${externalRead} external sources read${researchError ? `; failure: ${researchError}` : ''}${citationFree ? '; all passing sections written without citations (model general knowledge)' : ''}`,
    });
    // On resume the honest count names the kept sections too: the user
    // stopped mid-run, so "N dari M" must not pretend this run wrote
    // everything.
    const allFlaggedTitles = doc.sections.filter((s) => s.status === 'critic-flagged').map((s) => s.title);
    return this.#report(
      doc,
      [
        resuming
          ? `Writing resumed: ${written} remaining sections written in this run, ${keptBefore} already-written sections kept unchanged, ±${wordTotal} words written this run.`
          : `Composing finished: ${written} of ${doc.sections.length} sections written, ${flagged.length} critic-flagged, ±${wordTotal} words.`,
        `Web research: ${externalRead} external sources read, ${Object.keys(doc.citations).length} citations recorded on the document.`,
        ...(researchError ? [`Web research failed in this run: ${researchError} — sections were written as well as possible without those sources; check the connection/API key for source-based writing.`] : []),
        ...(citationFree ? ['No external sources could be read in this run — passing sections were written from the model general knowledge and marked citation-free, not with invented citations.'] : []),
        allFlaggedTitles.length > 0 ? `Sections FLAGGED by the critic (need review): ${allFlaggedTitles.join(', ')}.` : 'All sections passed the critic gate.',
        'DOCX export is available from the Report panel.',
      ].join(' '),
    );
  }

  /* ------------------------------------------------------------ re-layout */

  async #runRelayout(root: string, doc: DocumentState, prompt: string, docxPath: string): Promise<string> {
    this.#stage(doc, 'Reading the document style');
    const abs = await resolveConfinedPath(root, docxPath);
    const current = await inspectDocxStyles(abs).catch((error: unknown) => {
      throw new Error(`could not read DOCX ${docxPath}: ${error instanceof Error ? error.message : String(error)}`);
    });
    doc.styleTarget = abs;
    await writeDocument(root, doc);

    const target = parseStyleInstruction(prompt);
    if (!target) {
      return this.#report(
        doc,
        `Document read (current margins ${current.marginsCm.join('/')} cm, ${current.font} ${current.fontSizePt}pt, spacing ${current.lineSpacing}). The restyle instruction was not recognized — say for example: "margins 4-3-3-3, font Times New Roman 12pt, spacing 1.5, numbered headings".`,
      );
    }
    doc.styleOps = proposeStyleOps(current, target);
    await writeDocument(root, doc);
    await appendAudit(root, doc.id, { action: 'style-staged', detail: `${doc.styleOps.length} style changes proposed for ${docxPath}` });
    this.#emitFileChanged(doc);
    if (doc.styleOps.length === 0) {
      return this.#report(doc, 'The document already matches the instruction — no style changes need applying.');
    }

    this.#stage(doc, 'Waiting for restyle apply');
    try {
      await this.#stageGate(doc, 'style');
    } catch {
      return this.#report(doc, 'The restyle change list was cancelled. The original file was not modified.');
    }
    doc = (await readActiveDocument(root)) ?? doc;
    const result = await applyStyleOps(root, doc, abs, doc.styleOps);
    await appendAudit(root, doc.id, { action: 'style-applied', detail: `${result.path} (${result.bytes} bytes); the original was not overwritten` });
    await writeDocument(root, doc);
    this.#emitFileChanged(doc);
    return this.#report(doc, `Restyle applied: ${result.path} created from ${docxPath} (${result.bytes} bytes). The original file was never overwritten.`);
  }

  /* ------------------------------------------------------------ helpers */

  async #ensureDocument(root: string, kind: 'extract' | 'compose', prompt: string): Promise<DocumentState> {
    const existing = await readActiveDocument(root);
    if (existing && existing.kind === kind) return existing;
    if (existing) await archiveActiveDocument(root);
    return createActiveDocument(root, kind, prompt.slice(0, 80) || (kind === 'extract' ? 'Document extraction' : 'New document'));
  }

  async #parsedOf(root: string, doc: DocumentState, source: SourceInfo): Promise<ParsedSource> {
    const cached = await readParsedBlocks(root, doc.id, source.id);
    if (cached) return cached;
    return parseSourceFile(sourceFilePath(root, doc.id, source.filename));
  }

  /**
   * The staged gate (Slide doctrine): the panel shows the proposal,
   * the run waits here; the panel's release button settles it. A late
   * release (button hit before staging) settles immediately on arrival.
   */
  #stageGate(doc: DocumentState, kind: StagedGate['kind']): Promise<void> {
    if (this.#stagedRelease === 'release') {
      this.#stagedRelease = undefined;
      return Promise.resolve();
    }
    if (this.#stagedRelease === 'abandon') {
      this.#stagedRelease = undefined;
      return Promise.reject(new Error('staged review abandoned'));
    }
    if (this.#staged) return Promise.reject(new Error('another staged review is already waiting'));
    return new Promise<void>((resolvePromise, reject) => {
      this.#staged = { kind, docId: doc.id, resolve: resolvePromise, reject };
      this.#stage(doc, kind === 'schema' ? 'Waiting for schema approval' : kind === 'outline' ? 'Waiting for outline approval' : 'Waiting for restyle apply');
    });
  }

  #observingProvider(provider: LLMProvider): LLMProvider {
    return {
      name: provider.name,
      chat: async (messages, tools, options) => {
        const budget = this.#options.tokenBudget;
        if (budget?.exhausted) throw new TokenBudgetExhaustedError(budget);
        const model = provider.name;
        this.#options.onEvent?.({ type: 'model-request-started', model });
        try {
          // Domain-effective chat options merged under any per-call
          // values (per-call wins).
          const merged = this.#options.chatOptions ? { ...this.#options.chatOptions, ...options } : options;
          const response = await provider.chat(messages, tools, merged);
          budget?.add(response.usage);
          this.#options.onEvent?.({
            type: 'model-request-finished',
            model,
            ...(typeof response.usage?.prompt_tokens === 'number' ? { inputTokens: response.usage.prompt_tokens } : {}),
            ...(typeof response.usage?.completion_tokens === 'number' ? { outputTokens: response.usage.completion_tokens } : {}),
          });
          return response;
        } catch (error) {
          this.#options.onEvent?.({ type: 'model-request-finished', model });
          throw error;
        }
      },
      stream: (messages, tools, options) => provider.stream(messages, tools, options),
    };
  }

  #stage(doc: DocumentState, label: string): void {
    this.#options.setStage?.(label);
    this.#options.onEvent?.({ type: 'stage', docId: doc.id, stage: label });
  }

  /**
   * Cooperative pause (Dae Captain pill ⏸): suspend at this safe
   * checkpoint until the pause marker is cleared. document.json is the
   * source of truth and already persists every finished stage — resume
   * continues from here.
   */
  async #waitIfPaused(): Promise<void> {
    await this.#options.waitWhilePaused?.();
  }

  #emitFileChanged(doc: DocumentState): void {
    this.#options.onEvent?.({ type: 'file-changed', docId: doc.id, path: `.daedalus/documents/${doc.id}/document.json` });
  }

  async #report(doc: DocumentState, summary: string): Promise<string> {
    this.#options.onEvent?.({ type: 'report', docId: doc.id, summary });
    return [
      `Document "${doc.title}" (${doc.kind === 'extract' ? 'Extract' : 'Compose'})`,
      summary,
      'All changes are recorded in the document audit log (.daedalus/documents/<id>/audit.jsonl).',
    ].join('\n');
  }
}
