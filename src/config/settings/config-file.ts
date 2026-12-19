// Writing config.yaml: one change at a time, a backup of what was there,
// and the new file in place of the old in one step. Used by the settings
// window and by the pairing of machines.

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { logger } from '../../server/logger.ts';
import { configPath, formatConfigIssues, validateConfigText } from '../loader.ts';
import type { Config } from '../types.ts';
import { applyYamlEdits, type YamlEdit } from './yaml-edit.ts';

/** Backups kept; older ones are deleted. */
export const KEEP_BACKUPS = 20;

export function backupDir(): string {
  return join(dirname(configPath()), 'config-backups');
}

export const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

export async function writeAtomic(file: string, text: string): Promise<void> {
  const tmp = `${file}.settings-${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
  const mode = (await stat(file).catch(() => null))?.mode;
  await writeFile(tmp, text, mode !== undefined ? { mode: mode & 0o777 } : {});
  await rename(tmp, file);
}

export async function backup(text: string): Promise<string> {
  const dir = backupDir();
  await mkdir(dir, { recursive: true });
  const name = `config.yaml.${new Date().toISOString().replace(/[:.]/g, '-')}`;
  await writeFile(join(dir, name), text, { mode: 0o600 });
  const all = (await readdir(dir)).filter((f) => f.startsWith('config.yaml.')).sort();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) await unlink(join(dir, old)).catch(() => undefined);
  return name;
}

// One change of the file at a time: read, hash check, backup and write
// of an apply or a restore never interleave with another's.
let writing: Promise<unknown> = Promise.resolve();
export function oneAtATime<T>(f: () => Promise<T>): Promise<T> {
  const run = writing.then(f, f);
  writing = run.catch(() => undefined);
  return run;
}

/** somora's own change to the file. Throws, with nothing written, when
 *  the result would not be a valid configuration. `edits` as a function
 *  sees the file as it is now, with no other change in between. */
export async function editConfig(edits: YamlEdit[] | ((now: Config) => YamlEdit[]), why: string): Promise<void> {
  await oneAtATime(async () => {
    const file = configPath();
    const text = await readFile(file, 'utf8');
    let list = edits;
    if (typeof list === 'function') {
      const now = validateConfigText(text);
      if (!now.ok) throw new Error(`config.yaml is not valid:\n${formatConfigIssues(now.issues)}`);
      list = list(now.config);
    }
    const next = applyYamlEdits(text, list);
    if (next === text) return;
    const checked = validateConfigText(next);
    if (!checked.ok) throw new Error(`config.yaml would not be valid:\n${formatConfigIssues(checked.issues)}`);
    const saved = await backup(text);
    await writeAtomic(file, next);
    logger.info({ msg: 'config.edited', why, paths: list.map((e) => e.path.join('.')), backup: saved });
  });
}
