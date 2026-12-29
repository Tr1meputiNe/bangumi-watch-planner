import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// @ts-expect-error launcher is intentionally dependency-free packaged JavaScript
import { inspectService, launch, matchesTrackedCommand } from '../../packaging/macos/launcher.mjs';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn(), spawn: vi.fn() }));
vi.mock('node:fs', () => ({
  closeSync: vi.fn(), existsSync: () => true, mkdirSync: vi.fn(), openSync: vi.fn(), readFileSync: vi.fn(),
  rmSync: vi.fn(), statSync: vi.fn(), writeFileSync: vi.fn()
}));

const html = Buffer.from('<title>Bangumi</title>\r\n');
const client = createHash('sha256').update(html).digest('hex');
const url = 'http://127.0.0.1:3777';
const resources = fileURLToPath(new URL('../../packaging/macos/', import.meta.url));
const record = {
  pid: 123, version: '2.0.0',
  node: join(resources, 'runtime', 'node'),
  server: join(resources, 'dist', 'server', 'index.js')
};
const refused = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });

function planner(build?: string) {
  const headers = new Headers({ 'x-bwp-app': 'bangumi-watch-planner' });
  if (build) headers.set('x-bwp-client', build);
  return new Response('{}', { headers });
}

function mockPackage(version = record.version) {
  vi.mocked(readFileSync).mockImplementation(path => {
    switch (String(path).split(/[\\/]/).pop()) {
      case 'index.html': return html;
      case 'package.json': return JSON.stringify({ version });
      case 'server.json': return JSON.stringify(record);
      default: throw new Error('unexpected file');
    }
  });
}

describe('portable launcher service identity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, 'kill').mockReturnValue(true);
    mockPackage();
    vi.mocked(spawn).mockReturnValue({
      pid: 124, unref: vi.fn(), on: vi.fn(), exitCode: null, signalCode: null
    } as unknown as ReturnType<typeof spawn>);
  });

  afterEach(() => { vi.useRealTimers(); });

  it('opens the running planner only when its startup digest matches the current package bytes', async () => {
    const request = vi.fn(async () => planner(client));
    vi.stubGlobal('fetch', request);
    await launch();
    expect(request).toHaveBeenCalledWith(url + '/api/auth/status', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(execFileSync).toHaveBeenCalledWith('/usr/bin/open', [url]);
    expect(spawn).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
  });

  it.each([undefined, 'b'.repeat(64)])('does not reuse an older same-path, same-version build (%s)', async build => {
    vi.stubGlobal('fetch', async () => planner(build));
    await expect(launch()).rejects.toThrow(/退出.*重新打开/);
    expect(execFileSync).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
  });

  it('keeps a process with a reused PID alive, even when a different package version is recorded', async () => {
    mockPackage('2.1.0');
    vi.stubGlobal('fetch', async () => planner());
    vi.mocked(execFileSync).mockReturnValue('/another/program');
    await expect(launch()).rejects.toThrow(/退出.*重新打开/);
    expect(process.kill).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    expect(execFileSync).toHaveBeenCalledTimes(1);
  });

  it('rechecks the digest after switching away from a verified older process', async () => {
    vi.useFakeTimers();
    mockPackage('2.1.0');
    vi.mocked(execFileSync).mockReturnValue(record.node + ' ' + record.server);
    const request = vi.fn().mockResolvedValueOnce(planner())
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce(planner(client));
    vi.stubGlobal('fetch', request);
    const result = launch();
    await vi.advanceTimersByTimeAsync(200);
    await result;
    expect(process.kill).toHaveBeenCalledWith(record.pid, 'SIGTERM');
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(3);
    expect(execFileSync).toHaveBeenLastCalledWith('/usr/bin/open', [url]);
  });

  it('never opens a stale planner that appears while waiting for startup', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(refused)
      .mockResolvedValueOnce(planner('a'.repeat(64))));
    await expect(launch()).rejects.toThrow(/退出.*重新打开/);
    expect(execFileSync).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
  });

  it('distinguishes unrelated or unresponsive port occupants from a refused connection', async () => {
    expect(await inspectService(client, async () => new Response('{}'))).toBe('other');
    expect(await inspectService(client, async () => { throw new DOMException('timeout', 'TimeoutError'); })).toBe('other');
    expect(await inspectService(client, async () => { throw refused; })).toBe('absent');
  });

  it('never terminates a reused PID or a different command', () => {
    const record = { pid: 123, node: '/Applications/Planner App/node', server: '/Applications/Planner App/index.js' };
    expect(matchesTrackedCommand(record, '/Applications/Planner App/node /Applications/Planner App/index.js\n')).toBe(true);
    expect(matchesTrackedCommand(record, '/Applications/Other App/node /Applications/Other App/index.js')).toBe(false);
    expect(matchesTrackedCommand({ ...record, pid: 1 }, `${record.node} ${record.server}`)).toBe(false);
    expect(matchesTrackedCommand(null, '')).toBe(false);
  });
});

const windowsLauncher = new URL('../../packaging/windows/Start Bangumi Watch Planner.cmd', import.meta.url);

it('checks Windows service identity and build before either starting or opening the planner', async () => {
  const cmd = await readFile(windowsLauncher, 'utf8');
  expect(cmd).not.toMatch(/Get-FileHash|Invoke-WebRequest/);
  expect(cmd).toContain('[Security.Cryptography.SHA256]::Create()');
  expect(cmd).toContain("ReadAllBytes('dist\\client\\index.html')");
  expect(cmd).toContain('AllowAutoRedirect = $false');
  expect(cmd).toContain("Headers['X-BWP-Client']");
  expect(cmd).toMatch(/if errorlevel 3 goto oldService[\s\S]+if not errorlevel 1 goto open[\s\S]+Bangumi-Watch-Planner\.exe/);
  expect(cmd).toMatch(/:oldService\s+echo .*stop .*reopen/i);
});

it.runIf(process.platform === 'win32')('runs the CMD probe against a local fixture without opening or starting anything', async () => {
  const { execFile } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const cmd = await readFile(windowsLauncher, 'utf8');
  const probe = cmd.match(/\n:probe\s+([\s\S]+?)\s+:open/);
  if (!probe || !probe[1].includes(url) || /\bstart\b/i.test(probe[1])) throw new Error('Unexpected CMD probe');

  const cwd = await mkdtemp(join(tmpdir(), 'planner package '));
  let headers: Record<string, string> = { 'X-BWP-App': 'bangumi-watch-planner', 'X-BWP-Client': client };
  let unresponsive = false;
  const server = createServer((_req, res) => {
    if (unresponsive) return;
    res.writeHead(200, headers);
    res.end('{}');
  });
  const check = () => new Promise<number>((resolve, reject) => {
    execFile('cmd.exe', ['/d', '/c', 'probe.cmd'], { cwd, timeout: 10_000 }, (error, stdout, stderr) => {
      if (!error) resolve(0);
      else if (error.killed || typeof error.code !== 'number' || stderr) reject(error);
      else {
        if (stdout.trim()) console.info(stdout.trim());
        resolve(error.code);
      }
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string' || address.port === 3777) throw new Error('Unexpected test port');
    const script = probe[1].replaceAll(url, 'http://127.0.0.1:' + address.port);
    await writeFile(join(cwd, 'probe.cmd'), '@echo off\r\n' + script + '\r\n');
    await expect(check()).resolves.toBe(4);
    await mkdir(join(cwd, 'dist', 'client'), { recursive: true });
    await writeFile(join(cwd, 'dist', 'client', 'index.html'), html);
    await expect(check()).resolves.toBe(0);
    delete headers['X-BWP-Client'];
    await expect(check()).resolves.toBe(3);
    headers['X-BWP-Client'] = 'older';
    await expect(check()).resolves.toBe(3);
    headers = {};
    await expect(check()).resolves.toBe(2);
    unresponsive = true;
    await expect(check()).resolves.toBe(2);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await expect(check()).resolves.toBe(1);
  } finally {
    if (server.listening) server.close();
    await rm(cwd, { recursive: true, force: true });
  }
}, 45_000);
