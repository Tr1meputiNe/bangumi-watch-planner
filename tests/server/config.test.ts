import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('loadConfig', () => {
  it('preserves environment > local file > default file precedence with native dotenv syntax', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bwp-config-'));
    const keys = ['HOST', 'PORT', 'BANGUMI_CLIENT_ID', 'BANGUMI_CLIENT_SECRET'];
    const previous = keys.map((key) => process.env[key]);
    try {
      keys.forEach((key) => delete process.env[key]);
      process.env.HOST = '127.0.0.1';
      writeFileSync(join(dir, '.env.local'), 'HOST=0.0.0.0\nPORT=3888\nBANGUMI_CLIENT_SECRET="quoted=#value"\n');
      writeFileSync(join(dir, '.env'), 'PORT=3999\nBANGUMI_CLIENT_ID=test-app # comment\nBANGUMI_CLIENT_SECRET=fallback\n');
      expect(loadConfig(dir)).toMatchObject({
        host: '127.0.0.1', port: 3888, clientId: 'test-app', clientSecret: 'quoted=#value'
      });
    } finally {
      keys.forEach((key, index) => restoreEnv(key, previous[index]));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies the management allowlist even without a downloader', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bwp-management-'));
    const keys = ['BWP_QB_RSS_CLIENTS', 'BWP_QB_RSS_URL'];
    const before = keys.map(key => process.env[key]);
    try {
      keys.forEach(key => delete process.env[key]);
      expect(loadConfig(dir).managementClients).toEqual(['127.0.0.1', '::1']);
      process.env.BWP_QB_RSS_CLIENTS = '100.64.0.1, 100.64.0.2, ';
      expect(loadConfig(dir)).toMatchObject({ managementClients: ['100.64.0.1', '100.64.0.2'], rss: null });
    } finally {
      keys.forEach((key, i) => restoreEnv(key, before[i]));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('only advertises a WebDAV address without embedded credentials or tokens', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bwp-webdav-'));
    const keys = ['BWP_QB_RSS_URL', 'BWP_QB_RSS_USER', 'BWP_QB_RSS_PASSWORD', 'BWP_WEBDAV_USER', 'BWP_WEBDAV_URL'];
    const before = keys.map(key => process.env[key]);
    try {
      keys.forEach(key => { process.env[key] = 'test'; });
      for (const url of ['https://test:secret@host/', 'http://host/?token=test', 'file:///secret', 'invalid']) {
        process.env.BWP_WEBDAV_URL = url;
        expect(loadConfig(dir).rss?.webdav).toBeUndefined();
      }
      process.env.BWP_WEBDAV_URL = 'http://localhost:8787';
      expect(loadConfig(dir).rss?.webdav).toEqual({ url: 'http://localhost:8787/', username: 'test' });
    } finally {
      keys.forEach((key, i) => restoreEnv(key, before[i]));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('listens on loopback by default', () => {
    const previousHost = process.env.HOST;
    process.env.HOST = '';

    try {
      expect(loadConfig().host).toBe('127.0.0.1');
    } finally {
      restoreEnv('HOST', previousHost);
    }
  });

  it('allows LAN access when explicitly configured', () => {
    const previousHost = process.env.HOST;
    process.env.HOST = '0.0.0.0';

    try {
      expect(loadConfig().host).toBe('0.0.0.0');
    } finally {
      restoreEnv('HOST', previousHost);
    }
  });
});

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}
