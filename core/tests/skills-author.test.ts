import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSkill, loadSkillInventory, resolveSkillSearchDirs } from '../src/index.ts';

const dirs: string[] = [];

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('createSkill (authored skills)', () => {
  test('writes a loader-readable SKILL.md into the global skills dir', async () => {
    const home = temp('daedalus-author-home-');
    const workspace = temp('daedalus-author-ws-');
    const result = await createSkill(
      {
        name: 'my-playbook',
        description: 'Does the thing',
        body: '# My Playbook\n\nInstructions here.',
      },
      { homeDir: home },
    );
    expect(result).toEqual({ ok: true, name: 'my-playbook', path: join(home, '.daedalus', 'skills', 'my-playbook', 'SKILL.md') });

    // Round-trips through the real loader as a global skill.
    const inventory = await loadSkillInventory(resolveSkillSearchDirs(workspace, { homeDir: home }), {});
    const mine = inventory.find((skill) => skill.name === 'my-playbook');
    expect(mine).toMatchObject({ name: 'my-playbook', description: 'Does the thing', origin: 'global' });

    // Exactly the frontmatter the loader expects, style preserved.
    const raw = readFileSync(join(home, '.daedalus', 'skills', 'my-playbook', 'SKILL.md'), 'utf8');
    expect(raw).toBe(`---\nname: my-playbook\ndescription: Does the thing\n---\n\n# My Playbook\n\nInstructions here.\n`);
  });

  test('refuses to overwrite an existing skill without force', async () => {
    const home = temp('daedalus-author-exists-');
    await createSkill({ name: 'keep', description: 'First', body: '# Keep\n\nFirst.' }, { homeDir: home });
    const result = await createSkill({ name: 'keep', description: 'Second', body: '# Keep\n\nSecond.' }, { homeDir: home });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('already exists');
    // Force overwrites.
    const forced = await createSkill({ name: 'keep', description: 'Second', body: '# Keep\n\nSecond.' }, { homeDir: home, force: true });
    expect(forced.ok).toBe(true);
  });

  test('rejects invalid names, empty descriptions, and bodies without an H1', async () => {
    const home = temp('daedalus-author-invalid-');
    const badName = await createSkill({ name: 'bad name!', description: 'x', body: '# X\n\ny' }, { homeDir: home });
    expect(badName).toMatchObject({ ok: false });
    const noDesc = await createSkill({ name: 'fine', description: '  ', body: '# X\n\ny' }, { homeDir: home });
    expect(noDesc).toMatchObject({ ok: false });
    const noH1 = await createSkill({ name: 'fine', description: 'x', body: 'no heading' }, { homeDir: home });
    expect(noH1).toMatchObject({ ok: false });
  });
});