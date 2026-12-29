import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createRepository } from '../../src/server/db.js';

it('rolls back added columns and closes the connection if queue recovery fails during migration', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'planner-migration-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'previous.sqlite');
  const previous = createRepository(file);
  const id = await previous.enqueueOperation({
    resourceKey: 'subject:57', kind: 'set_collection', payload: '{}', rollback: '{}', retryUntil: '2099-01-01T00:00:00Z'
  });
  await previous.markOperationAttempt(id, '2026-01-01T00:00:00Z');
  previous.close();

  const fixture = new Database(file);
  try {
    fixture.exec(`
      alter table subjects drop column last_watched_at;
      alter table broadcast_overrides drop column air_weekday;
      create trigger fail_recovery before update on pending_operations
        begin select raise(abort, 'simulated recovery failure'); end;
    `);
    const close = vi.spyOn(Database.prototype, 'close');
    expect(() => createRepository(file)).toThrow('simulated recovery failure');
    expect(fixture.pragma('table_info(subjects)')).not.toContainEqual(expect.objectContaining({ name: 'last_watched_at' }));
    expect(fixture.pragma('table_info(broadcast_overrides)')).not.toContainEqual(expect.objectContaining({ name: 'air_weekday' }));
    expect(close).toHaveBeenCalledOnce();
    fixture.exec('drop trigger fail_recovery');
  } finally { fixture.close(); }

  const recovered = createRepository(file);
  try {
    expect(await recovered.getOperation(id)).toMatchObject({ state: 'queued', attempts: 1 });
  } finally { recovered.close(); }
});

it('closes the failed connection when an incompatible table prevents statement preparation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'planner-incompatible-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'damaged.sqlite');
  createRepository(file).close();
  const fixture = new Database(file);
  try {
    fixture.exec('alter table subjects drop column last_watched_at; alter table episodes drop column collection_type');
    const close = vi.spyOn(Database.prototype, 'close');
    expect(() => createRepository(file)).toThrow(/collection_type/);
    expect(close).toHaveBeenCalledOnce();
    expect(fixture.pragma('table_info(subjects)')).not.toContainEqual(expect.objectContaining({ name: 'last_watched_at' }));
  } finally { fixture.close(); }
});
