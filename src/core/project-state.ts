import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const legacyAreas = ['runs', 'handoffs', 'trials', 'bench', 'materials', 'memory-snapshots'];

function copyLegacyDirectory(source: string, dest: string, area: string): void {
  mkdirSync(dest, { mode: 0o700 });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const name = entry.name;
    if (area !== 'materials' && (name === 'write.lock' || name.endsWith('.tmp') || name.startsWith('.deleted-session-'))) continue;
    const from = join(source, name), to = join(dest, name);
    if (entry.isDirectory()) copyLegacyDirectory(from, to, area);
    else if (entry.isFile()) {
      copyFileSync(from, to);
      chmodSync(to, 0o600);
    }
  }
}

/** All frontends share one private journal per canonical working directory. */
export function projectStateDir(cwd: string): string {
  const project = realpathSync.native(cwd);
  const parent = process.env.UNIFY_PROJECTS_DIR || join(homedir(), '.unify', 'projects');
  if (!isAbsolute(parent)) throw new Error('UNIFY_PROJECTS_DIR 需要使用绝对路径');
  const dir = join(parent, createHash('sha256').update(project).digest('hex'));
  if (existsSync(dir)) return dir;

  const legacy = join(project, '.unify');
  if (!lstatSync(legacy, { throwIfNoEntry: false })?.isDirectory()) return dir;
  const areas = legacyAreas.filter(area => {
    if (!lstatSync(join(legacy, area), { throwIfNoEntry: false })?.isDirectory()) return false;
    // A home-directory workspace shared the old snapshot folder with personal memory.
    return area !== 'memory-snapshots' || !existsSync(homedir()) || project !== realpathSync.native(homedir());
  });
  if (!areas.length) return dir;

  // Publish a complete import at once. A concurrent first opener can win the rename.
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const staged = mkdtempSync(join(parent, '.import-'));
  try {
    for (const area of areas) copyLegacyDirectory(join(legacy, area), join(staged, area), area);
    try { renameSync(staged, dir); }
    catch (err) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? '') || !existsSync(dir)) throw err;
    }
  } finally { rmSync(staged, { recursive: true, force: true }); }
  return dir;
}
