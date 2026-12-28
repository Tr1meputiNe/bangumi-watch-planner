import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRepository, type Repository } from '../../src/server/db.js';
import { createOperationQueue } from '../../src/server/operation-queue.js';
import { BangumiApiError } from '../../src/server/bangumi-client.js';

describe('durable operation queue', () => {
  let tempDir: string;
  let repository: Repository;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bwp-operations-'));
    repository = createRepository(join(tempDir, 'test.sqlite'));
  });

  afterEach(() => {
    repository.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('lets another show write during a timeout while keeping the same show ordered', async () => {
    const writes: string[] = [];
    let now = Date.now();
    for (const [key, kind] of [['a', 'episodes_watched'], ['a', 'episodes_unwatched'], ['b', 'episodes_watched']] as const) {
      await repository.enqueueOperation({ resourceKey: key, kind, payload: '{}', rollback: '{}', retryUntil: new Date(now + 60_000).toISOString() });
    }
    const queue = createOperationQueue({
      repository, clock: () => new Date(now), delay: async ms => { now += ms; },
      execute: async op => {
        writes.push(op.resourceKey + '/' + op.kind);
        if (writes.length === 1) throw new BangumiApiError('timeout', 504);
      }
    });
    queue.start();
    await queue.waitForIdle();
    expect(writes).toEqual(['a/episodes_watched', 'b/episodes_watched', 'a/episodes_watched', 'a/episodes_unwatched']);
  });

  it('wakes on a new subject during backoff and flushes after a healthy sync', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const queue = createOperationQueue({ repository, execute: async op => {
        calls.push(op.resourceKey);
        if (calls.length === 1) throw new BangumiApiError('offline', 502, undefined, 'network');
      } });
      const input = { kind: 'episodes_watched' as const, payload: '{}', rollback: '{}' };
      await queue.enqueue({ ...input, resourceKey: 'a' });
      await vi.advanceTimersByTimeAsync(1);
      await queue.enqueue({ ...input, resourceKey: 'b' });
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toEqual(['a', 'b']);
      queue.notifyOnline();
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toEqual(['a', 'b', 'a']);
      expect(await repository.countPendingOperations()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('retries in order and keeps the last action as the final remote write', async () => {
    const writes: number[] = [];
    let firstAttempts = 0;
    const queue = createOperationQueue({
      repository,
      execute: vi.fn(async (operation) => {
        const payload = JSON.parse(operation.payload) as { type: number };
        if (payload.type === 4 && firstAttempts++ === 0) throw new Error('temporary');
        writes.push(payload.type);
      }),
      delay: async () => undefined
    });

    await queue.enqueue({
      resourceKey: 'subject:501',
      kind: 'set_collection',
      payload: JSON.stringify({ subjectId: 501, type: 4 }),
      rollback: '{}'
    });
    await queue.enqueue({
      resourceKey: 'subject:501',
      kind: 'set_collection',
      payload: JSON.stringify({ subjectId: 501, type: 3 }),
      rollback: '{}'
    });
    await queue.waitForIdle();

    expect(writes).toEqual([4, 3]);
    await expect(repository.countPendingOperations()).resolves.toBe(0);
  });

  it.each([
    new BangumiApiError('timeout', 504, undefined, 'timeout'),
    new BangumiApiError('offline', 502, undefined, 'network'),
    new BangumiApiError('slow down', 429),
    new BangumiApiError('temporarily unavailable', 503)
  ])('keeps writes ordered and local changes intact during a temporary outage: %s', async (error) => {
    let now = new Date('2026-07-19T04:00:00.000Z');
    const failed = vi.fn();
    const writes: string[] = [];
    const waits: number[] = [];
    const queue = createOperationQueue({
      repository,
      clock: () => now,
      execute: async ({ kind }) => {
        if (waits.length < 2) throw error;
        writes.push(kind);
      },
      delay: async (ms) => {
        waits.push(ms);
        now = new Date(now.getTime() + 120_000);
      },
      onFailed: failed
    });
    const input = { resourceKey: 'subject:1', payload: '{}', rollback: '{}' };
    await queue.enqueue({ ...input, kind: 'episodes_watched' });
    await queue.enqueue({ ...input, kind: 'episodes_unwatched' });
    await queue.waitForIdle();

    expect(waits[1]).toBeGreaterThan(waits[0]);
    expect(writes).toEqual(['episodes_watched', 'episodes_unwatched']);
    expect(failed).not.toHaveBeenCalled();
    expect(await repository.countPendingOperations()).toBe(0);
  });

  it('resumes a persisted timeout after restarting during the backoff', async () => {
    let now = new Date('2026-07-19T04:00:00.000Z');
    const execute = vi.fn().mockRejectedValueOnce(new BangumiApiError('timeout', 504, undefined, 'timeout'));
    const queue = createOperationQueue({
      repository, execute, clock: () => now,
      delay: async () => { throw new Error('simulated shutdown'); }
    });
    const id = await queue.enqueue({ resourceKey: 'subject:1', kind: 'episodes_watched', payload: '{}', rollback: '{}' });
    await expect(queue.waitForIdle()).rejects.toThrow('simulated shutdown');
    repository.close();
    now = new Date('2026-07-19T07:00:00.000Z');
    repository = createRepository(join(tempDir, 'test.sqlite'));
    expect(await repository.getNextOperation()).toMatchObject({ id, attempts: 1, state: 'queued' });
    const resumed = createOperationQueue({ repository, execute, clock: () => now });
    resumed.start();
    await resumed.waitForIdle();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(await repository.countPendingOperations()).toBe(0);
  });

  it('stops at the persisted outage deadline and skips dismissed operations', async () => {
    let now = new Date('2026-07-19T04:00:00.000Z');
    const execute = vi.fn().mockRejectedValueOnce(new BangumiApiError('timeout', 504));
    const queue = createOperationQueue({
      repository, execute, clock: () => now,
      delay: async () => { now = new Date(now.getTime() + 86_400_000); }
    });
    const id = await queue.enqueue({ resourceKey: 'subject:1', kind: 'set_collection', payload: '{}', rollback: '{}' });
    await queue.waitForIdle();
    expect(await repository.getOperation(id)).toMatchObject({ state: 'paused', retryUntil: now.toISOString() });
    await repository.dismissFailedOperation(id, now.toISOString());
    expect(await repository.getOperation(id)).toMatchObject({ state: 'dismissed' });
    queue.start();
    await queue.waitForIdle();
    expect(execute).toHaveBeenCalledOnce();
  });

  it('keeps an unattempted undo behind a paused write even after the undo expires', async () => {
    const now = new Date('2026-12-23T17:00:00.000Z');
    const input = { resourceKey: 'subject:1', payload: '{}', rollback: '{}', retryUntil: now.toISOString() };
    const first = await repository.enqueueOperation({ ...input, kind: 'episodes_watched' });
    await repository.markOperationAttempt(first, now.toISOString());
    const next = await repository.enqueueOperation({ ...input, kind: 'episodes_unwatched' });
    const execute = vi.fn();
    const queue = createOperationQueue({ repository, execute, clock: () => now });
    queue.start();
    await queue.waitForIdle();
    expect((await repository.getOperation(first))?.state).toBe('paused');
    expect((await repository.getOperation(next))?.state).toBe('queued');
    await queue.retry(first);
    await queue.waitForIdle();
    expect((await repository.getOperation(next))?.state).toBe('paused');
    expect(execute).toHaveBeenCalledOnce();
    expect(repository.pendingSubjectIds()).toEqual([1]);
  });

  it('does not use the outage retry window for a refused write', async () => {
    const execute = vi.fn().mockRejectedValueOnce(new BangumiApiError('forbidden', 403));
    const queue = createOperationQueue({ repository, execute, delay: async () => undefined });
    const id = await queue.enqueue({ resourceKey: 'subject:1', kind: 'set_collection', payload: '{}', rollback: '{}' });
    await queue.waitForIdle();
    expect(execute).toHaveBeenCalledOnce();
    expect(await repository.getOperation(id)).toMatchObject({ state: 'failed' });
  });

  it('marks an operation failed and invokes rollback after its retry minute expires', async () => {
    let now = new Date('2026-07-19T04:00:00.000Z');
    const failed = vi.fn(async () => undefined);
    const queue = createOperationQueue({
      repository,
      clock: () => now,
      execute: vi.fn(async () => { throw new Error('offline'); }),
      delay: async () => { now = new Date(now.getTime() + 30_000); },
      onFailed: failed
    });

    const id = await queue.enqueue({
      resourceKey: 'episode:11',
      kind: 'episodes_watched',
      payload: JSON.stringify({ subjectId: 1, episodeIds: [11] }),
      rollback: JSON.stringify({ episodes: [{ id: 11, collectionType: 0 }] })
    });
    await queue.waitForIdle();

    expect(failed).toHaveBeenCalledWith(expect.objectContaining({ id }), 'offline');
    await expect(repository.getNextOperation()).resolves.toBeNull();
    await expect(repository.countPendingOperations()).resolves.toBe(0);
  });

  it('does not repeat a remote write or block the queue when its completion callback fails', async () => {
    const writes: number[] = [];
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const queue = createOperationQueue({
      repository,
      execute: vi.fn(async (operation) => {
        writes.push(JSON.parse(operation.payload).subjectId as number);
      }),
      onComplete: vi.fn(async (operation) => {
        if (JSON.parse(operation.payload).subjectId === 501) throw new Error('local callback failed');
      })
    });

    for (const subjectId of [501, 502]) {
      await queue.enqueue({
        resourceKey: `subject:${subjectId}`,
        kind: 'set_collection',
        payload: JSON.stringify({ subjectId, type: 3 }),
        rollback: '{}'
      });
    }
    await queue.waitForIdle();

    expect(writes).toEqual([501, 502]);
    expect(consoleError).toHaveBeenCalledOnce();
    await expect(repository.countPendingOperations()).resolves.toBe(0);
    consoleError.mockRestore();
  });

  it('still retries and drains other shows if reporting an outage fails', async () => {
    let now = Date.now();
    const execute = vi.fn().mockRejectedValueOnce(new BangumiApiError('timeout', 504)).mockResolvedValue(undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const key of ['a', 'b']) {
      await repository.enqueueOperation({ resourceKey: key, kind: 'episodes_watched', payload: '{}', rollback: '{}',
        retryUntil: new Date(now + 60_000).toISOString() });
    }
    const queue = createOperationQueue({
      repository, execute, clock: () => new Date(now), delay: async ms => { now += ms; },
      onDeferred: async () => { throw new Error('notification failed'); }
    });
    queue.start();
    await queue.waitForIdle();
    expect(execute.mock.calls.map(([op]) => op.resourceKey)).toEqual(['a', 'b', 'a']);
    expect(await repository.countPendingOperations()).toBe(0);
    expect(consoleError).toHaveBeenCalledOnce();
  });

  it('continues after an expiry callback throws', async () => {
    const now = new Date('2026-07-19T04:00:00.000Z');
    const expiredId = await repository.enqueueOperation({
      resourceKey: 'subject:501',
      kind: 'set_collection',
      payload: JSON.stringify({ subjectId: 501, type: 4 }),
      rollback: '{}',
      retryUntil: now.toISOString()
    });
    await repository.enqueueOperation({
      resourceKey: 'subject:502',
      kind: 'set_collection',
      payload: JSON.stringify({ subjectId: 502, type: 3 }),
      rollback: '{}',
      retryUntil: new Date(now.getTime() + 60_000).toISOString()
    });
    const writes: number[] = [];
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const queue = createOperationQueue({
      repository,
      clock: () => now,
      execute: vi.fn(async (operation) => {
        writes.push(JSON.parse(operation.payload).subjectId as number);
      }),
      onFailed: vi.fn(async () => { throw new Error('rollback failed'); })
    });

    queue.start();
    await queue.waitForIdle();

    await expect(repository.getOperation(expiredId)).resolves.toMatchObject({ state: 'paused' });
    expect(writes).toEqual([502]);
    expect(consoleError).toHaveBeenCalledOnce();
    consoleError.mockRestore();
  });
});
