import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
  writeSync,
  type Stats,
} from "node:fs";
import { open, rename, unlink, type FileHandle } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

/**
 * Shared workspace path confinement (Fase 1.3).
 *
 * The workspace root is canonicalized with realpath first, so a workspace
 * reached through a symlink keeps working. A target is then walked one
 * existing component at a time: symlink components are resolved and the
 * walk continues from their real location, while a not-yet-existing suffix
 * is appended only under the nearest existing canonical ancestor. The
 * returned path therefore names a location inside the canonical workspace,
 * not merely a lexical path that starts with the workspace spelling.
 *
 * Legitimate symlinks whose resolved target remains inside the workspace
 * are allowed for reads and writes. For writes the caller gets the real
 * target path and the write helpers open it with O_NOFOLLOW where the
 * platform exposes that flag, so a final component swapped for a symlink
 * after resolution fails instead of being followed.
 *
 * Residual TOCTOU: Node's portable path APIs cannot atomically pin every
 * ancestor directory (there is no openat2-style dir-fd walk in the standard
 * library). O_NOFOLLOW protects the final component at open time and the
 * component walk rejects pre-existing escapes, but an attacker who can
 * concurrently rename an ancestor directory inside the workspace could
 * still race the check. Fully closing that race needs the OS sandbox in
 * Fase 1.5; this helper deliberately does not claim otherwise.
 */

export type WorkspacePathKind = "relative" | "absolute" | "windows-drive" | "unc" | "invalid";

export type ConfinedPathOptions = {
  /**
   * `resolve` (default) returns the real target of a final symlink.
   * `preserve` returns the symlink itself after proving its target stays
   * inside the workspace; use it only for rename/unlink-style operations
   * that must act on the link, never for reading or writing file content.
   */
  finalSymlink?: "resolve" | "preserve";
};

const MAX_SYMLINK_DEPTH = 40;

/**
 * Classify a user/model-supplied path without touching the filesystem.
 * Windows drive and UNC spellings are rejected on every platform: on Linux
 * `C:\...` or `\\server\share\...` would otherwise be treated as ordinary
 * relative file names, and the same workspace may later be opened on
 * Windows where those spellings escape. This is unit-testable on Linux;
 * live Windows behaviour remains BELUM DIUJI until run there.
 */
export function classifyWorkspacePath(input: string): WorkspacePathKind {
  if (typeof input !== "string" || input.includes("\0")) return "invalid";
  if (/^[a-zA-Z]:/.test(input)) return "windows-drive";
  if (/^\\\\/.test(input) || /^\/\//.test(input)) return "unc";
  if (isAbsolute(input)) return "absolute";
  return "relative";
}

function escapeError(detail?: string): Error {
  return new Error(detail ? `path escapes workspace root (${detail})` : "path escapes workspace root");
}

/** Segment-aware inside test: `/ws2` is not inside `/ws`, `..data` is a name. */
export function isPathInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Canonical form of a directory that may not exist yet: realpath of the
 * nearest existing ancestor plus the missing suffix. A broken symlink
 * ancestor is resolved through its link target so the result names the
 * location that would actually be created.
 */
export function canonicalizePathSync(path: string): string {
  return canonicalizeAbsolute(resolve(path), 0);
}

function canonicalizeAbsolute(absolute: string, depth: number): string {
  if (depth > MAX_SYMLINK_DEPTH) throw new Error(`too many levels of symbolic links: ${absolute}`);
  const { root } = parse(absolute);
  const segments = absolute.slice(root.length).split(sep).filter((segment) => segment.length > 0);
  let current = root;
  for (let index = 0; index < segments.length; index++) {
    const next = join(current, segments[index]!);
    let info: Stats;
    try {
      info = lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // Nearest existing ancestor is `current` (already canonical);
        // the remaining segments cannot contain `..` because callers
        // pass resolve()d paths, so appending them is safe.
        return join(current, ...segments.slice(index));
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      const linkTarget = readlinkSync(next);
      const redirected = resolve(dirname(next), linkTarget, ...segments.slice(index + 1));
      return canonicalizeAbsolute(redirected, depth + 1);
    }
    if (index < segments.length - 1 && !info.isDirectory()) {
      const error = new Error(`ENOTDIR: not a directory, '${next}'`) as NodeJS.ErrnoException;
      error.code = "ENOTDIR";
      throw error;
    }
    current = next;
  }
  return current;
}

/** Canonical workspace root (realpath; the root itself may be a symlink). */
export function canonicalWorkspaceRootSync(root: string): string {
  if (classifyWorkspacePath(root) === "unc" || classifyWorkspacePath(root) === "windows-drive") {
    // A workspace root supplied by the user on Windows may legitimately be
    // a drive path; only UNC roots are refused here because every later
    // join would inherit the network share. Drive roots on POSIX are
    // spelling errors, not directories.
    if (process.platform !== "win32" || classifyWorkspacePath(root) === "unc") throw escapeError("unsupported workspace root spelling");
  }
  return canonicalizeAbsolute(resolve(root), 0);
}

/**
 * Resolve `target` against `root` and return the canonical absolute path,
 * throwing when the resolved location leaves the workspace. Relative
 * targets are interpreted from the canonical root; absolute targets are
 * accepted only when their canonical location is inside the workspace
 * (including through the root's own symlink spelling).
 */
export function resolveConfinedPathSync(root: string, target: string, options: ConfinedPathOptions = {}): string {
  const kind = classifyWorkspacePath(target);
  if (kind === "invalid") throw escapeError("invalid path");
  if (kind === "unc") throw escapeError("unc paths are not allowed");
  // A drive-letter path is a foreign spelling on POSIX (reject), but on
  // Windows it is an ordinary absolute path and is judged by where it
  // canonically lands, exactly like a POSIX absolute path.
  if (kind === "windows-drive" && process.platform !== "win32") throw escapeError("windows-drive paths are not allowed");
  const rootReal = canonicalWorkspaceRootSync(root);

  if (options.finalSymlink === "preserve") {
    return resolvePreservingFinalSymlink(rootReal, target);
  }

  let candidate: string;
  if (kind === "absolute" || kind === "windows-drive") {
    candidate = resolve(target);
  } else {
    candidate = resolve(rootReal, target);
    // A relative path may climb out and back in lexically (`a/../../b`);
    // resolve() already normalized it, so a lexical escape here is final:
    // no symlink further down can legitimize a `../` exit.
    if (!isPathInside(rootReal, candidate)) throw escapeError();
  }
  const canonical = canonicalizeAbsolute(candidate, 0);
  if (!isPathInside(rootReal, canonical)) throw escapeError();
  return canonical;
}

function resolvePreservingFinalSymlink(rootReal: string, target: string): string {
  const kind = classifyWorkspacePath(target);
  const lexical = kind === "relative" ? resolve(rootReal, target) : resolve(target);
  if (kind === "relative" && !isPathInside(rootReal, lexical)) throw escapeError();
  const parent = dirname(lexical);
  const parentCanonical = canonicalizeAbsolute(parent, 0);
  if (!isPathInside(rootReal, parentCanonical)) throw escapeError();
  const preserved = join(parentCanonical, basename(lexical));
  // The link itself may live inside while pointing outside: renaming or
  // unlinking it is a write to the workspace entry, but the spec only
  // allows symlink components whose resolved target stays inside, so an
  // escaping final link is refused here too.
  let info: Stats | undefined;
  try {
    info = lstatSync(preserved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (info?.isSymbolicLink()) {
    const resolvedTarget = canonicalizeAbsolute(resolve(parentCanonical, readlinkSync(preserved)), 0);
    if (!isPathInside(rootReal, resolvedTarget)) throw escapeError();
  }
  return preserved;
}

/** Async wrapper; resolution itself is a short synchronous component walk. */
export async function resolveConfinedPath(root: string, target: string, options: ConfinedPathOptions = {}): Promise<string> {
  return resolveConfinedPathSync(root, target, options);
}

/** Workspace-relative spelling of a confined target (for display/search). */
export function confinedRelativePathSync(root: string, target: string): string {
  return relative(canonicalWorkspaceRootSync(root), resolveConfinedPathSync(root, target));
}

/**
 * Create `target` (and missing parents) inside the workspace, verifying
 * each created/existing component. Returns the canonical directory.
 */
export function ensureConfinedDirSync(root: string, target: string): string {
  const rootReal = canonicalWorkspaceRootSync(root);
  // The root itself may not exist yet (e.g. a fresh TaskStore home):
  // rootReal is already canonical (nearest existing ancestor + missing
  // suffix), so creating that suffix cannot follow a symlink out.
  let rootInfo: Stats;
  try {
    rootInfo = lstatSync(rootReal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    mkdirSync(rootReal, { recursive: true });
    rootInfo = lstatSync(rootReal);
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    const error = new Error(`ENOTDIR: not a directory, '${rootReal}'`) as NodeJS.ErrnoException;
    error.code = "ENOTDIR";
    throw error;
  }
  const resolved = resolveConfinedPathSync(root, target);
  const rel = relative(rootReal, resolved);
  if (rel === "") return rootReal;
  let current = rootReal;
  for (const segment of rel.split(sep)) {
    const next = join(current, segment);
    let info: Stats | undefined;
    try {
      info = lstatSync(next);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!info) {
      try {
        mkdirSync(next);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      info = lstatSync(next);
    }
    if (info.isSymbolicLink()) {
      // Appeared (or was swapped in) after resolution: only an in-workspace
      // target may be descended into, and the walk continues from the
      // canonical location rather than through the link spelling.
      const canonical = canonicalizeAbsolute(next, 0);
      if (!isPathInside(rootReal, canonical)) throw escapeError();
      current = canonical;
      continue;
    }
    if (!info.isDirectory()) {
      const error = new Error(`ENOTDIR: not a directory, '${next}'`) as NodeJS.ErrnoException;
      error.code = "ENOTDIR";
      throw error;
    }
    current = next;
  }
  return current;
}

export async function ensureConfinedDir(root: string, target: string): Promise<string> {
  return ensureConfinedDirSync(root, target);
}

function noFollowFlag(): number {
  return typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
}

export type ConfinedWriteOptions = {
  encoding?: BufferEncoding;
  mode?: number;
  /** Create missing parent directories inside the workspace (default true). */
  createParents?: boolean;
};

/**
 * Write a file inside the workspace. The final component is opened with
 * O_WRONLY|O_CREAT|O_TRUNC|O_NOFOLLOW (where available) on the canonical
 * target, so writing through an in-workspace symlink updates its real
 * target and a swapped-in final symlink is refused by the kernel.
 */
export async function writeConfinedFile(
  root: string,
  target: string,
  data: string | Uint8Array,
  options: ConfinedWriteOptions = {},
): Promise<string> {
  const resolved = resolveConfinedPathSync(root, target);
  if (options.createParents !== false) ensureConfinedDirSync(root, dirname(resolved));
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | noFollowFlag();
  let handle: FileHandle;
  try {
    handle = await open(resolved, flags, options.mode ?? 0o666);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw escapeError("final component is a symlink");
    throw error;
  }
  try {
    await handle.writeFile(data, options.encoding ? { encoding: options.encoding } : undefined);
  } finally {
    await handle.close();
  }
  return resolved;
}

/**
 * Atomic variant: write to an O_EXCL temp file in the canonical parent
 * directory, then rename over the canonical target. A pre-planted symlink
 * at the temp name is refused by O_EXCL, and rename replaces the target
 * entry itself rather than following a final symlink.
 */
export async function writeConfinedFileAtomic(
  root: string,
  target: string,
  data: string | Uint8Array,
  options: ConfinedWriteOptions = {},
): Promise<string> {
  const resolved = resolveConfinedPathSync(root, target);
  const parent = dirname(resolved);
  if (options.createParents !== false) ensureConfinedDirSync(root, parent);
  const tmp = join(parent, `.daedalus-tmp-${process.pid}-${randomUUID()}`);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowFlag();
  const handle = await open(tmp, flags, options.mode ?? 0o666);
  try {
    await handle.writeFile(data, options.encoding ? { encoding: options.encoding } : undefined);
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, resolved);
  } catch (error) {
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
  return resolved;
}

/** Append to a confined file (audit logs), O_NOFOLLOW on the final entry. */
export async function appendConfinedFile(
  root: string,
  target: string,
  data: string | Uint8Array,
  options: ConfinedWriteOptions = {},
): Promise<string> {
  const resolved = resolveConfinedPathSync(root, target);
  if (options.createParents !== false) ensureConfinedDirSync(root, dirname(resolved));
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | noFollowFlag();
  let handle: FileHandle;
  try {
    handle = await open(resolved, flags, options.mode ?? 0o666);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw escapeError("final component is a symlink");
    throw error;
  }
  try {
    await handle.appendFile(data, options.encoding ? { encoding: options.encoding } : undefined);
  } finally {
    await handle.close();
  }
  return resolved;
}

/** Synchronous twin of writeConfinedFile for sync call sites (restore, server). */
export function writeConfinedFileSync(
  root: string,
  target: string,
  data: string | Uint8Array,
  options: ConfinedWriteOptions = {},
): string {
  const resolved = resolveConfinedPathSync(root, target);
  if (options.createParents !== false) ensureConfinedDirSync(root, dirname(resolved));
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | noFollowFlag();
  let fd: number;
  try {
    fd = openSync(resolved, flags, options.mode ?? 0o666);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw escapeError("final component is a symlink");
    throw error;
  }
  try {
    if (typeof data === "string") writeFileSync(fd, data, options.encoding ?? "utf8");
    else writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
  return resolved;
}

/**
 * Read a file inside the workspace through an O_NOFOLLOW descriptor on the
 * canonical target. Returns the raw bytes; callers decode.
 */
export async function readConfinedFile(root: string, target: string): Promise<Buffer> {
  const resolved = resolveConfinedPathSync(root, target);
  const flags = constants.O_RDONLY | noFollowFlag();
  let handle: FileHandle;
  try {
    handle = await open(resolved, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw escapeError("final component is a symlink");
    throw error;
  }
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export function readConfinedFileSync(root: string, target: string): Buffer {
  const resolved = resolveConfinedPathSync(root, target);
  const flags = constants.O_RDONLY | noFollowFlag();
  let fd: number;
  try {
    fd = openSync(resolved, flags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw escapeError("final component is a symlink");
    throw error;
  }
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** True when `target` exists (lstat) and resolves inside the workspace. */
export function confinedExistsSync(root: string, target: string): boolean {
  try {
    return existsSync(resolveConfinedPathSync(root, target));
  } catch {
    return false;
  }
}
