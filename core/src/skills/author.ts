import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { daedalusGlobalSkillsDir, type SkillDirOptions } from './loader.ts';

/**
 * Skill authoring (managed skills): a playbook the agent (or a user via
 * `daedalus skills create`) writes so future runs discover it through the
 * normal loader — same `<name>/SKILL.md` layout, same global directory,
 * same `read_skill` path. Authoring "skills" is just writing files in the
 * loader's own format; there is no separate execution channel.
 *
 * These are deliberately kept out of the bundled installer: bundled skills
 * ship with the build and are re-copied idempotently, whereas authored
 * skills are user data that must never be overwritten by a relaunch.
 */

/** A skill to write: frontmatter `name` + `description` + Markdown body. */
export type AuthoredSkill = {
  name: string;
  description: string;
  body: string;
};

/** Validation result shape shared by createSkill and CLI surface. */
export type WriteSkillResult =
  | { ok: true; name: string; path: string }
  | { ok: false; name: string; reason: string };

/** Reject names that would never round-trip through the loader's layout. */
function invalidNameReason(name: string): string | undefined {
  const trimmed = name.trim();
  if (!trimmed) return 'skill name is empty';
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(trimmed)) {
    return `skill name must start with a letter/digit and contain only letters, digits, dots, underscores, or hyphens (got "${trimmed}")`;
  }
  return undefined;
}

/**
 * Write an authored skill into the Daedalus-global skills directory
 * (`$DAEDALUS_HOME/skills` when absolute, else `~/.daedalus/skills`).
 * A same-name skill is only overwritten when `force` is true — authored
 * skills never clobber user work by accident. Returns a structured
 * result rather than throwing, so the CLI and Web can render a clean
 * message instead of a stack trace.
 */
export async function createSkill(
  skill: AuthoredSkill,
  options: { force?: boolean } & SkillDirOptions = {},
): Promise<WriteSkillResult> {
  const name = skill.name.trim();
  const invalid = invalidNameReason(name);
  if (invalid) return { ok: false, name, reason: invalid };
  const description = skill.description.trim();
  if (!description) return { ok: false, name, reason: 'skill description is empty' };
  const body = skill.body.trim();
  if (!body || !body.startsWith('#')) {
    return { ok: false, name, reason: 'skill body must be non-empty Markdown starting with an H1 heading' };
  }

  const root = daedalusGlobalSkillsDir(options);
  const dir = join(root, name);
  const path = join(dir, 'SKILL.md');
  if (options.force !== true) {
    try {
      await stat(path);
      return { ok: false, name, reason: `skill "${name}" already exists — pass force to overwrite it` };
    } catch {
      // missing — install below
    }
  }
  const content = `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
  await mkdir(dir, { recursive: true });
  await writeFile(path, content, 'utf8');
  return { ok: true, name, path };
}