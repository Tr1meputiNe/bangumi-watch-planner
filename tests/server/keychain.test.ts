import { beforeEach, describe, expect, it, vi } from 'vitest';

const execFile = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ execFile }));

import { createKeychainTokenStore } from '../../src/server/keychain.js';

describe('macOS Keychain token updates', () => {
  beforeEach(() => { execFile.mockReset(); });

  it('keeps the old token if updating it fails', async () => {
    let stored = 'old-refresh';
    execFile.mockImplementation((_command, args: string[], _options, callback = _options) => {
      if (args[0] === 'add-generic-password') {
        callback(new Error('Keychain unavailable'));
      } else if (args[0] === 'find-generic-password') {
        callback(null, { stdout: `${stored}\n`, stderr: '' });
      } else if (args[0] === 'delete-generic-password') {
        stored = '';
        callback(null, { stdout: '', stderr: '' });
      }
    });
    const store = createKeychainTokenStore('test-service', 'test-account');

    await expect(store.setRefreshToken('new-refresh')).rejects.toMatchObject({ statusCode: 503, expose: true });
    expect(await store.getRefreshToken()).toBe('old-refresh');
    expect(execFile.mock.calls.map(([, args]) => args[0])).not.toContain('delete-generic-password');
    expect(execFile.mock.calls[0][1]).toContain('-U');
  });

  it('retains the last read credential through temporary locked-keychain failures', async () => {
    execFile.mockImplementationOnce((_command, _args, _options, callback = _options) => callback(null, { stdout: 'refresh-token\n', stderr: '' }))
      .mockImplementationOnce((_command, _args, _options, callback = _options) => callback(Object.assign(new Error('locked with private stderr'), { code: 36 })));
    const store = createKeychainTokenStore();
    expect(await store.getRefreshToken()).toBe('refresh-token');
    expect(await store.getRefreshToken()).toBe('refresh-token');
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(execFile.mock.calls[0][2]).toMatchObject({ timeout: 5000 });
  });

  it('reports temporary unavailability rather than logging a new process out', async () => {
    execFile.mockImplementation((_command, _args, _options, callback = _options) => callback(Object.assign(new Error('sensitive security stderr'), { code: 36 })));
    const store = createKeychainTokenStore();
    const failure = await store.getRefreshToken().catch((error) => error);
    expect(failure).toMatchObject({ statusCode: 503, expose: true });
    expect(failure.message).toBe('系统钥匙串暂时无法访问，请解锁后重试');
    expect(failure.message).not.toContain('sensitive');
  });

  it('clears the fallback when the keychain explicitly reports an externally deleted item', async () => {
    execFile.mockImplementationOnce((_command, _args, _options, callback = _options) => callback(null, { stdout: 'old-token', stderr: '' }))
      .mockImplementationOnce((_command, _args, _options, callback = _options) => callback(Object.assign(new Error('missing'), { code: 44 })))
      .mockImplementationOnce((_command, _args, _options, callback = _options) => callback(Object.assign(new Error('locked'), { code: 36 })));
    const store = createKeychainTokenStore();
    expect(await store.getRefreshToken()).toBe('old-token');
    expect(await store.getRefreshToken()).toBeNull();
    await expect(store.getRefreshToken()).rejects.toMatchObject({ statusCode: 503 });
  });

  it('observes external rotation and uses the newest successful write for temporary failures', async () => {
    let stored = 'old-token';
    let locked = false;
    execFile.mockImplementation((_command, args: string[], _options, callback = _options) => {
      if (locked) return callback(Object.assign(new Error('locked'), { code: 36 }));
      if (args[0] === 'add-generic-password') stored = args.at(-1)!;
      callback(null, { stdout: args[0] === 'find-generic-password' ? stored : '', stderr: '' });
    });
    const store = createKeychainTokenStore();
    expect(await store.getRefreshToken()).toBe('old-token');
    stored = 'externally-rotated';
    expect(await store.getRefreshToken()).toBe('externally-rotated');
    await store.setRefreshToken('rotated-by-app');
    locked = true;
    expect(await store.getRefreshToken()).toBe('rotated-by-app');
    await expect(store.setRefreshToken('failed-update')).rejects.toMatchObject({ statusCode: 503 });
    expect(await store.getRefreshToken()).toBe('rotated-by-app');
  });

  it.each([null, 44])('clears fallback after successful or already-missing deletion (%s)', async (code) => {
    execFile.mockImplementationOnce((_command, _args, _options, callback = _options) => callback(null, { stdout: 'old-token', stderr: '' }))
      .mockImplementationOnce((_command, _args, _options, callback = _options) => code === null ? callback(null, { stdout: '', stderr: '' }) : callback(Object.assign(new Error('missing'), { code })))
      .mockImplementationOnce((_command, _args, _options, callback = _options) => callback(Object.assign(new Error('locked'), { code: 36 })));
    const store = createKeychainTokenStore();
    await store.getRefreshToken();
    await store.deleteRefreshToken();
    await expect(store.getRefreshToken()).rejects.toMatchObject({ statusCode: 503 });
  });

  it('does not discard a credential when deletion fails temporarily', async () => {
    execFile.mockImplementationOnce((_command, _args, _options, callback = _options) => callback(null, { stdout: 'old-token', stderr: '' }))
      .mockImplementation((_command, _args, _options, callback = _options) => callback(Object.assign(new Error('locked'), { code: 36 })));
    const store = createKeychainTokenStore();
    await store.getRefreshToken();
    await expect(store.deleteRefreshToken()).rejects.toMatchObject({ statusCode: 503 });
    expect(await store.getRefreshToken()).toBe('old-token');
  });
});
