import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, posix, relative, sep } from 'node:path';

/**
 * Repo map + Plan localization (Fase 2.4).
 *
 * Parser choice, with the evidence that decided it:
 * - tree-sitter is NOT in the tree (no dependency, no grammar packages) and
 *   its Node binding is a native module — exactly the class of dependency
 *   that is problematic to install in restricted environments and on user
 *   machines. Rejected for now; the symbol/import shape below is parser-
 *   agnostic, so a tree-sitter backend can slot in later.
 * - The TypeScript compiler API IS already present (`typescript ~6.0.2`),
 *   but only as a devDependency of core/cli/server — a production install
 *   of core is not guaranteed to carry it. So it is loaded opportunistically
 *   (dynamic import, fail-silent, the same posture as
 *   workflow/verify-checks.ts) and used for exact TS/JS AST extraction
 *   when resolvable.
 * - When it is not resolvable, a deterministic regex extractor covers
 *   TS/JS declarations/exports/imports at slightly lower fidelity
 *   (no nested-scope attribution). Other languages (Python, Go, Rust,
 *   Java/Kotlin, Ruby, PHP, C/C++, C#) always use the regex extractor:
 *   graceful degradation, never a hard failure. LSP document symbols were
 *   considered and rejected as the primary source: they need a running
 *   language server per language, which Plan mode cannot assume.
 *
 * The map is cached incrementally: a caller-owned cache keyed by
 * workspace-relative path stores {mtimeMs, size, hash, entry}; a file is
 * re-parsed only when mtime/size changed AND the content hash differs
 * (a touch without an edit reuses the parse). Rendering is size-bounded
 * by an approximate token budget (chars/4, the same estimator family as
 * the context meter) and ranked by structural importance (import
 * in-degree, exported symbols), so the most load-bearing files survive
 * truncation. Localization is deterministic lexical scoring with
 * human-readable reasons — no embeddings, no model call — so a Plan
 * step can cite exactly why a file was suggested, and tests can pin it.
 */

export type RepoSymbolKind = 'function' | 'class' | 'interface' | 'type' | 'enum' | 'const' | 'method' | 'variable';

export type RepoSymbol = {
  name: string;
  kind: RepoSymbolKind;
  exported: boolean;
  /** 1-based line of the declaration. */
  line: number;
};

export type RepoImport = {
  /** Raw module specifier as written (`./foo.ts`, `node:fs`, `react`). */
  specifier: string;
  /** Workspace-relative resolved target, when the specifier is relative and resolves to a mapped file. */
  resolved?: string;
  /** Imported binding names, when statically visible. */
  names: string[];
};

export type RepoFileEntry = {
  /** Workspace-relative POSIX path. */
  path: string;
  language: string;
  symbols: RepoSymbol[];
  imports: RepoImport[];
  /** Files in the map that import this file (filled after resolution). */
  importedBy: string[];
  /** Structural importance score used for rendering rank. */
  importance: number;
  sizeBytes: number;
};

export type RepoMapStats = {
  files: number;
  symbols: number;
  exportedSymbols: number;
  importEdges: number;
  resolvedEdges: number;
  /** Files actually parsed this run. */
  parsed: number;
  /** Files served from the incremental cache this run. */
  reused: number;
  /** True when the file cap cut the walk short. */
  truncated: boolean;
  durationMs: number;
  /** Which TS/JS extractor ran: exact AST or the regex fallback. */
  parser: 'typescript' | 'regex';
};

export type RepoMap = {
  root: string;
  files: RepoFileEntry[];
  byPath: Map<string, RepoFileEntry>;
  stats: RepoMapStats;
};

type CacheRecord = { mtimeMs: number; size: number; hash: string; entry: RepoFileEntry };

/** Caller-owned incremental cache; reuse one per workspace across turns. */
export class RepoMapCache {
  readonly records = new Map<string, CacheRecord>();
  clear(): void {
    this.records.clear();
  }
  get size(): number {
    return this.records.size;
  }
}

export type GenerateRepoMapOptions = {
  cache?: RepoMapCache;
  /** Hard cap on mapped files (walk order is sorted, so the cap is deterministic). Default 2000. */
  maxFiles?: number;
  /** Skip files larger than this (generated bundles). Default 512 KiB. */
  maxFileBytes?: number;
  /** Force the regex extractor even when the TS compiler is resolvable (tests, A/B). */
  forceRegex?: boolean;
};

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.daedalus', 'dist', 'build', 'out', 'coverage',
  '.next', '.turbo', '.cache', 'target', '__pycache__', '.venv', 'venv',
  'vendor', '.idea', '.vscode',
]);

const LANGUAGE_BY_EXT: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.py': 'python', '.go': 'go', '.rs': 'rust', '.java': 'java', '.kt': 'kotlin',
  '.kts': 'kotlin', '.rb': 'ruby', '.php': 'php', '.c': 'c', '.h': 'c',
  '.cpp': 'cpp', '.cc': 'cpp', '.hpp': 'cpp', '.cs': 'csharp', '.swift': 'swift',
  '.scala': 'scala', '.lua': 'lua', '.sh': 'shell', '.bash': 'shell',
};

const TS_JS = new Set(['typescript', 'javascript']);
const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[^.]+$/;

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

async function walk(root: string, maxFiles: number): Promise<{ paths: string[]; truncated: boolean }> {
  const paths: string[] = [];
  let truncated = false;
  const visit = async (dir: string): Promise<void> => {
    if (truncated) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (entry.name.startsWith('.') && entry.name !== '.') {
        // Hidden dirs/files are state, not source (.git, .daedalus, caches).
        continue;
      }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) await visit(full);
      } else if (entry.isFile()) {
        if (!(extname(entry.name).toLowerCase() in LANGUAGE_BY_EXT)) continue;
        if (paths.length >= maxFiles) {
          truncated = true;
          return;
        }
        paths.push(toPosix(relative(root, full)));
      }
    }
  };
  await visit(root);
  paths.sort();
  return { paths, truncated };
}

// ---------------------------------------------------------------------------
// TypeScript compiler extractor (opportunistic)
// ---------------------------------------------------------------------------

type TsModule = typeof import('typescript');
let tsModulePromise: Promise<TsModule | undefined> | undefined;

function loadTypeScript(): Promise<TsModule | undefined> {
  tsModulePromise ??= import('typescript').then(
    (mod) => mod as TsModule,
    () => undefined,
  );
  return tsModulePromise;
}

function parseWithTypeScript(ts: TsModule, path: string, source: string): { symbols: RepoSymbol[]; imports: RepoImport[] } {
  const kind = path.endsWith('.tsx') ? ts.ScriptKind.TSX
    : path.endsWith('.jsx') ? ts.ScriptKind.JSX
    : path.endsWith('.js') || path.endsWith('.mjs') || path.endsWith('.cjs') ? ts.ScriptKind.JS
    : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, /* setParentNodes */ true, kind);
  const symbols: RepoSymbol[] = [];
  const imports: RepoImport[] = [];
  const lineOf = (node: { getStart(sourceFile?: unknown): number }): number =>
    sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const isExported = (node: { modifiers?: readonly { kind: number }[] }): boolean =>
    (node.modifiers ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
      const names: string[] = [];
      const clause = stmt.importClause;
      if (clause?.name) names.push(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings) {
        if (ts.isNamespaceImport(bindings)) names.push(bindings.name.text);
        else for (const el of bindings.elements) names.push(el.name.text);
      }
      imports.push({ specifier: stmt.moduleSpecifier.text, names });
      continue;
    }
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const names: string[] = [];
        if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) names.push(el.name.text);
        }
        imports.push({ specifier: stmt.moduleSpecifier.text, names });
      } else if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        // `export { foo }` — mark already-collected symbols exported.
        for (const el of stmt.exportClause.elements) {
          const local = (el.propertyName ?? el.name).text;
          const found = symbols.find((s) => s.name === local);
          if (found) found.exported = true;
          else symbols.push({ name: el.name.text, kind: 'variable', exported: true, line: lineOf(stmt) });
        }
      }
      continue;
    }
    const exported = isExported(stmt as { modifiers?: readonly { kind: number }[] });
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      symbols.push({ name: stmt.name.text, kind: 'function', exported, line: lineOf(stmt) });
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      symbols.push({ name: stmt.name.text, kind: 'class', exported, line: lineOf(stmt) });
      for (const member of stmt.members) {
        if ((ts.isMethodDeclaration(member) || ts.isGetAccessor(member) || ts.isSetAccessor(member)) && member.name && ts.isIdentifier(member.name)) {
          symbols.push({ name: `${stmt.name.text}.${member.name.text}`, kind: 'method', exported, line: lineOf(member) });
        }
      }
    } else if (ts.isInterfaceDeclaration(stmt)) {
      symbols.push({ name: stmt.name.text, kind: 'interface', exported, line: lineOf(stmt) });
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      symbols.push({ name: stmt.name.text, kind: 'type', exported, line: lineOf(stmt) });
    } else if (ts.isEnumDeclaration(stmt)) {
      symbols.push({ name: stmt.name.text, kind: 'enum', exported, line: lineOf(stmt) });
    } else if (ts.isVariableStatement(stmt)) {
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) {
          const init = decl.initializer;
          const callable = init !== undefined && (ts.isArrowFunction(init) || ts.isFunctionExpression(init));
          symbols.push({
            name: decl.name.text,
            kind: callable ? 'function' : isConst ? 'const' : 'variable',
            exported,
            line: lineOf(decl),
          });
        }
      }
    }
  }
  return { symbols, imports };
}

// ---------------------------------------------------------------------------
// Regex extractor (fallback + non-TS/JS languages)
// ---------------------------------------------------------------------------

const REGEX_PATTERNS: Record<string, Array<{ re: RegExp; kind: RepoSymbolKind }>> = {
  typescript: [
    { re: /^(export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: 'function' },
    { re: /^(export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
    { re: /^(export\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface' },
    { re: /^(export\s+)?type\s+([A-Za-z_$][\w$]*)\s*[=<]/, kind: 'type' },
    { re: /^(export\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum' },
    { re: /^(export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|function\b)/, kind: 'function' },
    { re: /^(export\s+)?const\s+([A-Za-z_$][\w$]*)/, kind: 'const' },
    { re: /^(export\s+)?(?:let|var)\s+([A-Za-z_$][\w$]*)/, kind: 'variable' },
  ],
  python: [
    { re: /^(?:async\s+)?def\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^class\s+([A-Za-z_]\w*)/, kind: 'class' },
  ],
  go: [
    { re: /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/, kind: 'type' },
  ],
  rust: [
    { re: /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/, kind: 'type' },
    { re: /^\s*(pub(?:\([^)]*\))?\s+)?impl(?:<[^>]*>)?\s+(?:[\w:]+\s+for\s+)?([A-Za-z_]\w*)/, kind: 'class' },
  ],
  java: [
    { re: /^\s*(public\s+)?(?:final\s+|abstract\s+)?(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/, kind: 'class' },
  ],
  kotlin: [
    { re: /^\s*(public\s+)?(?:suspend\s+)?fun\s+(?:<[^>]*>\s*)?([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(public\s+)?(?:data\s+|sealed\s+|abstract\s+|open\s+)?(?:class|interface|object)\s+([A-Za-z_]\w*)/, kind: 'class' },
  ],
  ruby: [
    { re: /^\s*def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/, kind: 'function' },
    { re: /^\s*(?:class|module)\s+([A-Z]\w*)/, kind: 'class' },
  ],
  php: [
    { re: /^\s*(public\s+|private\s+|protected\s+)?(?:static\s+)?function\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(?:final\s+|abstract\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/, kind: 'class' },
  ],
  c: [{ re: /^([A-Za-z_][\w\s\*]*?)\b([A-Za-z_]\w*)\s*\([^;]*\)\s*\{/, kind: 'function' }],
  cpp: [
    { re: /^\s*(?:class|struct)\s+([A-Za-z_]\w*)/, kind: 'class' },
    { re: /^([A-Za-z_][\w:\s\*&<>]*?)\b([A-Za-z_]\w*)\s*\([^;]*\)\s*(?:const\s*)?\{/, kind: 'function' },
  ],
  csharp: [
    { re: /^\s*(public\s+)?(?:static\s+|sealed\s+|abstract\s+)?(?:class|interface|struct|enum|record)\s+([A-Za-z_]\w*)/, kind: 'class' },
  ],
  swift: [
    { re: /^\s*(public\s+)?func\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(public\s+)?(?:final\s+)?(?:class|struct|enum|protocol|actor)\s+([A-Za-z_]\w*)/, kind: 'class' },
  ],
  scala: [
    { re: /^\s*(?:private\s+)?def\s+([A-Za-z_]\w*)/, kind: 'function' },
    { re: /^\s*(?:final\s+|sealed\s+|abstract\s+)?(?:class|trait|object)\s+([A-Za-z_]\w*)/, kind: 'class' },
  ],
  lua: [{ re: /^\s*(?:local\s+)?function\s+([\w.:]+)/, kind: 'function' }],
  shell: [{ re: /^\s*(?:function\s+)?([A-Za-z_][\w-]*)\s*\(\)\s*\{/, kind: 'function' }],
};
REGEX_PATTERNS.javascript = REGEX_PATTERNS.typescript!;

function parseWithRegex(language: string, source: string): { symbols: RepoSymbol[]; imports: RepoImport[] } {
  const symbols: RepoSymbol[] = [];
  const imports: RepoImport[] = [];
  const patterns = REGEX_PATTERNS[language] ?? [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (TS_JS.has(language)) {
      const imp = line.match(/^\s*import\s+(?:type\s+)?(?:(.+?)\s+from\s+)?['"]([^'"]+)['"]/);
      const reExport = line.match(/^\s*export\s+(?:\{([^}]*)\}|\*)\s+from\s+['"]([^'"]+)['"]/);
      const req = line.match(/require\(\s*['"]([^'"]+)['"]\s*\)/);
      if (imp) {
        const names = (imp[1] ?? '')
          .replace(/[{}]/g, ' ')
          .split(',')
          .map((n) => n.trim().split(/\s+as\s+/).pop()?.trim() ?? '')
          .filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
        imports.push({ specifier: imp[2]!, names });
        continue;
      }
      if (reExport) {
        imports.push({ specifier: reExport[2]!, names: [] });
        continue;
      }
      if (req) imports.push({ specifier: req[1]!, names: [] });
    } else if (language === 'python') {
      const from = line.match(/^\s*from\s+([\w.]+)\s+import\s+(.+)/);
      const plain = line.match(/^\s*import\s+([\w.]+)/);
      if (from) imports.push({ specifier: from[1]!, names: from[2]!.replace(/[()]/g, '').split(',').map((n) => n.trim().split(/\s+as\s+/)[0]!).filter(Boolean) });
      else if (plain) imports.push({ specifier: plain[1]!, names: [] });
    } else if (language === 'go') {
      const imp = line.match(/^\s*(?:import\s+)?(?:\w+\s+)?"([^"]+)"/);
      if (imp && (line.includes('import') || /^\s*[\w.]*\s*"/.test(line))) imports.push({ specifier: imp[1]!, names: [] });
    } else if (language === 'rust') {
      const use = line.match(/^\s*(?:pub\s+)?use\s+([\w:]+)/);
      if (use) imports.push({ specifier: use[1]!, names: [] });
    } else if (language === 'java' || language === 'kotlin' || language === 'scala') {
      const imp = line.match(/^\s*import\s+([\w.]+)/);
      if (imp) imports.push({ specifier: imp[1]!, names: [] });
    } else if (language === 'c' || language === 'cpp') {
      const inc = line.match(/^\s*#include\s*[<"]([^>"]+)[>"]/);
      if (inc) imports.push({ specifier: inc[1]!, names: [] });
    }
    for (const { re, kind } of patterns) {
      const m = line.match(re);
      if (!m) continue;
      // Capture layout: group 1 = export/public marker (when present),
      // last group = name. C/C++ patterns put the return type first.
      const name = m[m.length - 1]!;
      if (!name || name === 'if' || name === 'for' || name === 'while' || name === 'return') break;
      const exported = TS_JS.has(language)
        ? Boolean(m[1]?.includes('export'))
        : language === 'python' || language === 'go'
          ? /^[A-Z]/.test(name) || !name.startsWith('_')
          : Boolean(m[1]);
      if (!symbols.some((s) => s.name === name && s.line === i + 1)) {
        symbols.push({ name, kind, exported, line: i + 1 });
      }
      break;
    }
  }
  // `export { a, b }` (no from): mark collected symbols exported.
  if (TS_JS.has(language)) {
    for (const m of source.matchAll(/^\s*export\s*\{([^}]*)\}\s*;?\s*$/gm)) {
      for (const part of m[1]!.split(',')) {
        const local = part.trim().split(/\s+as\s+/)[0]?.trim();
        const found = symbols.find((s) => s.name === local);
        if (found) found.exported = true;
      }
    }
  }
  return { symbols, imports };
}

// ---------------------------------------------------------------------------
// Map generation
// ---------------------------------------------------------------------------

const RESOLVE_EXTS = ['', '.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs', '.py', '.go', '.rs'];
const RESOLVE_INDEX = ['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'index.mjs', '__init__.py', 'mod.rs'];

function resolveImport(fromPath: string, specifier: string, known: Set<string>): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const base = posix.normalize(posix.join(posix.dirname(fromPath), specifier));
  // NodeNext style: `./foo.js` in source maps to `foo.ts` on disk.
  const candidates = [base];
  if (/\.(js|jsx|mjs|cjs)$/.test(base)) candidates.push(base.replace(/\.(js|jsx|mjs|cjs)$/, '.ts'), base.replace(/\.(js|jsx|mjs|cjs)$/, '.tsx'));
  for (const candidate of candidates) {
    for (const ext of RESOLVE_EXTS) {
      if (known.has(candidate + ext)) return candidate + ext;
    }
    for (const index of RESOLVE_INDEX) {
      const p = `${candidate}/${index}`;
      if (known.has(p)) return p;
    }
  }
  return undefined;
}

export async function generateRepoMap(root: string, options: GenerateRepoMapOptions = {}): Promise<RepoMap> {
  const started = performance.now();
  const maxFiles = options.maxFiles ?? 2_000;
  const maxFileBytes = options.maxFileBytes ?? 512 * 1024;
  const cache = options.cache;
  const ts = options.forceRegex ? undefined : await loadTypeScript();
  const { paths, truncated } = await walk(root, maxFiles);
  const known = new Set(paths);
  const entries: RepoFileEntry[] = [];
  let parsed = 0;
  let reused = 0;

  for (const path of paths) {
    const full = join(root, ...path.split('/'));
    let info;
    try {
      info = await stat(full);
    } catch {
      continue;
    }
    if (info.size > maxFileBytes) continue;
    const cached = cache?.records.get(path);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      entries.push(cached.entry);
      reused++;
      continue;
    }
    let source: string;
    try {
      source = await readFile(full, 'utf8');
    } catch {
      continue;
    }
    const hash = createHash('sha256').update(source).digest('hex');
    if (cached && cached.hash === hash) {
      // Touched but unchanged: refresh the stamp, keep the parse.
      cached.mtimeMs = info.mtimeMs;
      cached.size = info.size;
      entries.push(cached.entry);
      reused++;
      continue;
    }
    const language = LANGUAGE_BY_EXT[extname(path).toLowerCase()] ?? 'unknown';
    const { symbols, imports } = ts && TS_JS.has(language)
      ? parseWithTypeScript(ts, path, source)
      : parseWithRegex(language, source);
    const entry: RepoFileEntry = {
      path, language, symbols, imports, importedBy: [], importance: 0, sizeBytes: info.size,
    };
    cache?.records.set(path, { mtimeMs: info.mtimeMs, size: info.size, hash, entry });
    entries.push(entry);
    parsed++;
  }

  // Drop cache records for files that no longer exist.
  if (cache) {
    for (const key of [...cache.records.keys()]) {
      if (!known.has(key)) cache.records.delete(key);
    }
  }

  // Resolve edges + importance (recomputed every run: cheap, and cached
  // entries must reflect the current graph, not the graph at parse time).
  const byPath = new Map(entries.map((e) => [e.path, e]));
  let importEdges = 0;
  let resolvedEdges = 0;
  for (const entry of entries) entry.importedBy = [];
  for (const entry of entries) {
    for (const imp of entry.imports) {
      importEdges++;
      imp.resolved = resolveImport(entry.path, imp.specifier, known);
      if (imp.resolved) {
        resolvedEdges++;
        byPath.get(imp.resolved)?.importedBy.push(entry.path);
      }
    }
  }
  for (const entry of entries) {
    const exported = entry.symbols.filter((s) => s.exported).length;
    const isIndex = /(^|\/)index\.[^.]+$/.test(entry.path);
    entry.importance =
      entry.importedBy.length * 3 +
      Math.min(exported, 20) +
      (isIndex ? 5 : 0) -
      (TEST_FILE.test(entry.path) ? 8 : 0);
  }

  const stats: RepoMapStats = {
    files: entries.length,
    symbols: entries.reduce((n, e) => n + e.symbols.length, 0),
    exportedSymbols: entries.reduce((n, e) => n + e.symbols.filter((s) => s.exported).length, 0),
    importEdges,
    resolvedEdges,
    parsed,
    reused,
    truncated,
    durationMs: Math.round(performance.now() - started),
    parser: ts ? 'typescript' : 'regex',
  };
  return { root, files: entries, byPath, stats };
}

// ---------------------------------------------------------------------------
// Rendering (size-bounded, ranked)
// ---------------------------------------------------------------------------

export const DEFAULT_REPO_MAP_TOKEN_BUDGET = 1_200;

function fileLine(entry: RepoFileEntry, maxSymbols: number): string {
  const exported = entry.symbols.filter((s) => s.exported);
  const shown = (exported.length > 0 ? exported : entry.symbols).slice(0, maxSymbols);
  const symbolText = shown.map((s) => `${s.kind} ${s.name}`).join(', ');
  const more = (exported.length > 0 ? exported.length : entry.symbols.length) - shown.length;
  const deps = entry.imports.filter((i) => i.resolved).map((i) => i.resolved!);
  const depText = deps.length > 0 ? ` -> ${[...new Set(deps)].slice(0, 6).join(', ')}` : '';
  return `- ${entry.path}${symbolText ? `: ${symbolText}${more > 0 ? ` (+${more} more)` : ''}` : ''}${depText}`;
}

/**
 * Render the map for context injection under an approximate token budget
 * (chars/4). Files are ranked by importance (or by localization score
 * when a query is given); whatever does not fit is summarized in one
 * honest truncation line, never silently dropped.
 */
export function renderRepoMap(
  map: RepoMap,
  options: { tokenBudget?: number; query?: string; maxSymbolsPerFile?: number } = {},
): string {
  const budgetChars = Math.max(400, (options.tokenBudget ?? DEFAULT_REPO_MAP_TOKEN_BUDGET) * 4);
  const ranked = options.query
    ? localizeTask(map, options.query, { limit: map.files.length }).map((hit) => hit.entry)
    : [...map.files].sort((a, b) => b.importance - a.importance || a.path.localeCompare(b.path));
  const header = `Repository map (${map.stats.files} files, ${map.stats.symbols} symbols, ${map.stats.resolvedEdges} resolved import edges; ranked by ${options.query ? 'relevance to the task' : 'structural importance'}):`;
  const lines = [header];
  let used = header.length + 1;
  let shown = 0;
  for (const entry of ranked) {
    const line = fileLine(entry, options.maxSymbolsPerFile ?? 8);
    if (used + line.length + 1 > budgetChars) break;
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  if (shown < ranked.length) {
    lines.push(`… (${ranked.length - shown} more files not shown — use glob/grep to explore beyond this map)`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Localization (deterministic, explainable)
// ---------------------------------------------------------------------------

const STOPWORDS = new Set([
  // English
  'the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'on', 'for', 'with', 'when',
  'is', 'are', 'be', 'add', 'fix', 'make', 'update', 'change', 'implement',
  'support', 'use', 'using', 'new', 'into', 'from', 'that', 'this', 'it',
  // Indonesian
  'yang', 'dan', 'di', 'ke', 'dari', 'untuk', 'pada', 'dengan', 'ini', 'itu',
  'buat', 'tambah', 'tambahkan', 'perbaiki', 'ubah', 'agar', 'supaya', 'saat',
  'tidak', 'bisa', 'ada', 'jadi', 'juga', 'atau', 'dalam', 'sebagai',
]);

/** Split identifiers/paths into lowercase word tokens (camelCase, snake_case, kebab, dots, slashes). */
export function tokenizeForLocalization(text: string): string[] {
  const tokens: string[] = [];
  for (const raw of text.split(/[^A-Za-z0-9]+/)) {
    if (!raw) continue;
    const parts = raw
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(' ');
    for (const part of parts) {
      const token = part.toLowerCase();
      if (token.length >= 2 && !STOPWORDS.has(token)) tokens.push(token);
    }
  }
  return tokens;
}

export type LocalizationHit = {
  entry: RepoFileEntry;
  score: number;
  /** Human-readable, deterministic reasons, strongest first. */
  reasons: string[];
  /** Symbols in this file that matched the task text. */
  matchedSymbols: RepoSymbol[];
};

/**
 * Rank candidate files/symbols for a task description. Scoring is purely
 * lexical and deterministic: exact path mention > exact symbol name >
 * path-token match > symbol-token match > import-name match, with
 * structural importance as a small tie-breaker and test files demoted
 * unless the task mentions tests. Every point is explained in `reasons`.
 */
export function localizeTask(
  map: RepoMap,
  taskText: string,
  options: { limit?: number } = {},
): LocalizationHit[] {
  const limit = options.limit ?? 10;
  const queryTokens = [...new Set(tokenizeForLocalization(taskText))];
  const lowerTask = taskText.toLowerCase();
  // Whole-token view of the task for exact symbol mentions: a symbol
  // named `task` must not "match" inside the word `taskNotes` prose,
  // and `run` must not match inside `running`.
  const rawTaskTokens = new Set(taskText.toLowerCase().split(/[^a-z0-9_$]+/).filter(Boolean));
  const wantsTests = /\b(test|tests|spec|pengujian)\b/i.test(taskText);
  const hits: LocalizationHit[] = [];
  // IDF token weights: a rare word ("keychain", "clearing") is far more
  // localizing than a ubiquitous one ("task", "plan", "tool"), which
  // appears in hundreds of files. Document frequency is computed over
  // path+symbol tokens of the whole map, deterministically.
  const docFreq = new Map<string, number>();
  for (const entry of map.files) {
    const seen = new Set(tokenizeForLocalization(entry.path));
    for (const symbol of entry.symbols) {
      for (const token of tokenizeForLocalization(symbol.name)) seen.add(token);
    }
    for (const token of seen) docFreq.set(token, (docFreq.get(token) ?? 0) + 1);
  }
  const weight = (token: string): number =>
    Math.log(1 + map.files.length / (1 + (docFreq.get(token) ?? 0)));

  for (const entry of map.files) {
    let score = 0;
    const reasons: Array<{ points: number; text: string }> = [];
    const matchedSymbols: RepoSymbol[] = [];

    if (lowerTask.includes(entry.path.toLowerCase())) {
      score += 100;
      reasons.push({ points: 100, text: 'path named in the task' });
    }
    const pathTokens = new Set(tokenizeForLocalization(entry.path));
    const baseTokens = new Set(tokenizeForLocalization(entry.path.split('/').pop() ?? ''));
    for (const token of queryTokens) {
      if (baseTokens.has(token)) {
        const points = 6 * weight(token);
        score += points;
        reasons.push({ points, text: `file name matches "${token}"` });
      } else if (pathTokens.has(token)) {
        const points = 2.5 * weight(token);
        score += points;
        reasons.push({ points, text: `path contains "${token}"` });
      }
    }
    // Symbol-token points saturate per query token: a huge generic file
    // with dozens of symbols containing "task" earns that token once,
    // not dozens of times, so it cannot outrank the one file whose
    // name/symbols match specifically. Exact-name mentions and path
    // matches stay uncapped — they are specific by construction.
    const symbolTokenBest = new Map<string, number>();
    for (const symbol of entry.symbols) {
      const symbolLower = symbol.name.toLowerCase();
      if (symbolLower.length >= 3 && rawTaskTokens.has(symbolLower)) {
        const points = symbol.exported ? 40 : 25;
        score += points;
        matchedSymbols.push(symbol);
        reasons.push({ points, text: `symbol ${symbol.name} named in the task` });
        continue;
      }
      const symbolTokens = new Set(tokenizeForLocalization(symbol.name));
      let matched = false;
      for (const token of queryTokens) {
        if (!symbolTokens.has(token)) continue;
        matched = true;
        const points = (symbol.exported ? 3 : 1.5) * weight(token);
        if (points > (symbolTokenBest.get(token) ?? 0)) symbolTokenBest.set(token, points);
      }
      if (matched) {
        matchedSymbols.push(symbol);
        reasons.push({ points: 1, text: `symbol ${symbol.name} matches task words` });
      }
    }
    for (const points of symbolTokenBest.values()) score += points;
    for (const imp of entry.imports) {
      for (const name of imp.names) {
        if (name.length >= 3 && rawTaskTokens.has(name.toLowerCase())) {
          score += 4;
          reasons.push({ points: 4, text: `imports ${name}` });
        }
      }
    }
    if (score === 0) continue;
    // Structural importance only breaks near-ties; it never outranks a
    // lexical match. Test files are demoted unless asked for.
    score += Math.min(entry.importance, 30) * 0.1;
    if (!wantsTests && TEST_FILE.test(entry.path)) score *= 0.5;
    reasons.sort((a, b) => b.points - a.points);
    hits.push({
      entry,
      score: Math.round(score * 10) / 10,
      reasons: [...new Set(reasons.map((r) => r.text))].slice(0, 4),
      matchedSymbols: matchedSymbols.slice(0, 6),
    });
  }
  hits.sort((a, b) => b.score - a.score || b.entry.importance - a.entry.importance || a.entry.path.localeCompare(b.entry.path));
  return hits.slice(0, limit);
}

/**
 * The Plan-mode prompt section: ranked candidate files with exact paths,
 * matched symbols, and why each was picked — plus the standing order to
 * cite exact paths/symbols in every plan step and to verify candidates
 * with read tools before treating them as fact.
 */
export function planLocalizationSection(
  map: RepoMap,
  taskText: string,
  options: { tokenBudget?: number; limit?: number } = {},
): string {
  const hits = localizeTask(map, taskText, { limit: options.limit ?? 10 });
  const budgetChars = Math.max(400, (options.tokenBudget ?? DEFAULT_REPO_MAP_TOKEN_BUDGET) * 4);
  const lines = [
    'Repository map + task localization (deterministic, generated from the workspace — candidates, not proof):',
    `Mapped ${map.stats.files} files / ${map.stats.symbols} symbols / ${map.stats.resolvedEdges} resolved import edges.`,
  ];
  if (hits.length === 0) {
    lines.push('No file matched the task text lexically — explore with glob/grep and name the exact files you find.');
  } else {
    lines.push('Most likely files for this task (verify each with read tools before relying on it):');
    for (const hit of hits) {
      const symbols = hit.matchedSymbols.length > 0
        ? ` [${hit.matchedSymbols.map((s) => `${s.kind} ${s.name} (line ${s.line})`).join(', ')}]`
        : '';
      lines.push(`- ${hit.entry.path}${symbols} — ${hit.reasons.join('; ')}`);
    }
  }
  lines.push(
    'In the plan documents, every step must reference the exact workspace-relative file path(s) and, where relevant, the exact symbol name(s) from this map (or from your own exploration) — never a vague area like "the context code". If a candidate turns out wrong, say so in the plan and name the file that is actually right.',
  );
  let text = lines.join('\n');
  if (text.length > budgetChars) {
    // Keep the header + instruction; shed candidate lines from the end.
    while (lines.length > 4 && lines.join('\n').length > budgetChars) {
      lines.splice(lines.length - 2, 1);
    }
    text = lines.join('\n');
  }
  return text;
}
