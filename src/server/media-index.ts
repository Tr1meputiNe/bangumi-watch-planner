import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { access, lstat, mkdir, realpath } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { SyncRepository } from './types.js';

export const indexKey = 'planner_media_v1';
const completed = z.array(z.object({
  id: z.string(), hash: z.string(), path: z.string(), subjectId: z.number().int().positive(), episodeId: z.number().int().positive(),
  rootId: z.string().optional()
}));
export type RecordRow = z.infer<typeof completed>[number];

export async function readMediaIndex(repo: Pick<SyncRepository, 'getSetting'>) {
  const stored = (await repo.getSetting(indexKey)) ?? '[]';
  return { stored, saved: completed.parse(JSON.parse(stored)) };
}

export function identity(path: string, stat: Stats) {
  return createHash('sha256').update(JSON.stringify([path, stat.dev, stat.ino, stat.size, stat.mtimeMs])).digest('hex');
}

export async function rootIdentity(root: string) {
  const stat = await lstat(root, { bigint: true }).catch(() => null);
  if (!stat?.isDirectory() || await realpath(root).catch(() => '') !== root) return;
  if (!await access(root, constants.R_OK | constants.X_OK).then(() => true, () => false)) return;
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

export function underRoot(root: string, row: RecordRow) {
  return row.path.startsWith(join(root, String(row.subjectId), String(row.episodeId)) + sep) && resolve(row.path) === row.path;
}

export async function verifiedRootId(root: string, saved: RecordRow[], initialize = false) {
  const local = saved.filter(row => underRoot(root, row));
  if (initialize && !local.length) await mkdir(root, { recursive: true, mode: 0o700 });
  const current = await rootIdentity(root);
  if (!current || !local.length || local.some(row => row.rootId === current)) return current;
  // A legacy index or manually moved library needs a known original, not just a recreated episode folder.
  for (const row of local) {
    if (await realpath(row.path).catch(() => '') !== row.path) continue;
    const file = await lstat(row.path).catch(() => null);
    if (file?.isFile() && file.nlink === 1 && identity(row.path, file) === row.id) return current;
  }
}
