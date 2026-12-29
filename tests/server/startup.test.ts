import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRepository, type Repository } from '../../src/server/db.js';
import type { syncAnimeCollections } from '../../src/server/sync.js';
import type { DashboardService } from '../../src/server/types.js';

const calibrationKey = 'sync_calibration_weekly_v2';
const runtime = vi.hoisted(() => ({
  dbPath: '', authenticated: true, sync: vi.fn<typeof syncAnimeCollections>(),
  active: undefined as { dashboard: DashboardService; repository: Repository } | undefined
}));

// Exercise the real server wiring, persistence and sync queue without binding a socket.
vi.mock('../../src/server/config.js', () => ({ loadConfig: () => ({ dbPath: runtime.dbPath }) }));
vi.mock('../../src/server/app.js', () => ({ buildApp: () => ({ listen: async () => {} }) }));
vi.mock('../../src/server/oauth.js', () => ({
  createOAuthManager: () => ({ getAuthStatus: async () => ({ authenticated: runtime.authenticated, username: 'demo' }) })
}));
vi.mock('../../src/server/scheduler.js', () => ({
  startScheduler: (deps: typeof runtime.active) => { runtime.active = deps; }
}));
vi.mock('../../src/server/sync.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/server/sync.js')>(), syncAnimeCollections: runtime.sync
}));

async function boot() {
  runtime.active?.repository.close();
  runtime.active = undefined;
  vi.resetModules();
  await import('../../src/server/index.js');
  await setImmediate();
  return runtime.active!;
}

describe('first full calibration', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'planner-startup-'));
    runtime.dbPath = join(directory, 'planner.sqlite');
    runtime.authenticated = true;
    runtime.sync.mockReset().mockImplementation(async ({ mode }) => ({ mode, subjectsSynced: 2, episodesSynced: 3 }));
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected network request'); }));
  });

  afterEach(() => {
    runtime.active?.repository.close();
    runtime.active = undefined;
    rmSync(directory, { recursive: true, force: true });
  });

  it('defers calibration while a local operation protects a subject', async () => {
    const db = createRepository(runtime.dbPath);
    const id = await db.enqueueOperation({
      resourceKey: 'subject:101', kind: 'episodes_watched', payload: '{"episodeIds":[111]}', rollback: '{}', retryUntil: '2027-01-01'
    });
    await db.failOperation(id, 'offline', '2026-12-26', 'paused');
    db.close();
    const { repository, dashboard } = await boot();
    expect(runtime.sync.mock.calls[0][0].protectedSubjectIds?.has(101)).toBe(true);
    expect(await repository.getSetting(calibrationKey)).toBeNull();
    await repository.completeOperation(id);
    await dashboard.syncNow('full');
    expect(await repository.getSetting(calibrationKey)).toBeTruthy();
  });

  it('upgrades a previously calibrated database only once', async () => {
    const old = createRepository(runtime.dbPath);
    await old.setSetting('sync_calibration_incremental_v1', '2026-09-01');
    old.close();
    const { repository } = await boot();
    expect(runtime.sync).toHaveBeenCalledWith(expect.objectContaining({ mode: 'full' }));
    expect(await repository.getSetting(calibrationKey)).toBeTruthy();
    await boot();
    expect(runtime.sync).toHaveBeenCalledTimes(1);
  });

  it('counts the full sync started at first login and shares concurrent requests', async () => {
    runtime.authenticated = false;
    const { dashboard, repository } = await boot();
    expect(runtime.sync).not.toHaveBeenCalled();
    runtime.authenticated = true;
    dashboard.startSync('full');
    await dashboard.syncNow('full');
    expect(await repository.getSetting(calibrationKey)).toBeTruthy();
    await boot();
    expect(runtime.sync).toHaveBeenCalledTimes(1);
  });

  it('retries an incomplete calibration after restart even if an incremental check succeeded', async () => {
    runtime.sync.mockResolvedValueOnce({ mode: 'full', subjectsSynced: 1, episodesSynced: 1, subjectsFailed: 1 });
    const { dashboard, repository } = await boot();
    await dashboard.syncNow('incremental');
    expect(await repository.getSetting(calibrationKey)).toBeNull();
    await boot();
    await boot();
    expect(runtime.sync.mock.calls.map(([input]) => input.mode)).toEqual(['full', 'incremental', 'full']);
  });

  it('queues one successful full sync behind an incremental recovery and then stops retrying', async () => {
    runtime.sync.mockRejectedValueOnce(new Error('offline'));
    const { dashboard, repository } = await boot();
    expect(await repository.getSetting(calibrationKey)).toBeNull();
    const incremental = dashboard.syncNow('incremental');
    const full = dashboard.syncNow('full');
    const duplicate = dashboard.syncNow('full');
    await Promise.all([incremental, full, duplicate]);
    expect(await repository.getSetting(calibrationKey)).toBeTruthy();
    await boot();
    expect(runtime.sync.mock.calls.map(([input]) => input.mode)).toEqual(['full', 'incremental', 'full']);
  });
});
