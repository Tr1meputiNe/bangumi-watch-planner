import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const baseUrl = 'http://127.0.0.1:3777';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function inspectService(client, request = fetch) {
  try {
    const response = await request(`${baseUrl}/api/auth/status`, { signal: AbortSignal.timeout(1500), redirect: 'error' });
    if (!response.ok || response.headers.get('x-bwp-app') !== 'bangumi-watch-planner') return 'other';
    return response.headers.get('x-bwp-client') === client ? 'ours' : 'outdated';
  } catch (error) {
    return error.cause?.code === 'ECONNREFUSED' ? 'absent' : 'other';
  }
}

function checkCompatibility(state) {
  if (state === 'other') throw new Error('无法确认 3777 端口上的服务，请稍后重试或先关闭占用服务。');
  if (state === 'outdated') throw new Error('后台服务与当前安装包不匹配，请先退出旧版 Bangumi Watch Planner 服务，再重新打开应用。');
}

export function matchesTrackedCommand(record, command) {
  return Number.isInteger(record?.pid) && record.pid > 1
    && typeof record.node === 'string' && typeof record.server === 'string'
    && command.trim() === `${record.node} ${record.server}`;
}

export async function launch() {
  const resources = dirname(fileURLToPath(import.meta.url));
  const userData = join(homedir(), 'Library', 'Application Support', 'BangumiWatchPlanner');
  const logs = join(userData, 'logs');
  const lock = join(userData, 'startup.lock');
  const pidFile = join(userData, 'server.json');
  const version = JSON.parse(readFileSync(join(resources, 'package.json'), 'utf8')).version;
  const client = createHash('sha256').update(readFileSync(join(resources, 'dist', 'client', 'index.html'))).digest('hex');
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const node = join(resources, 'runtime', 'node');
  const server = join(resources, 'dist', 'server', 'index.js');
  let locked = false;
  for (let attempt = 0; attempt < 60 && !locked; attempt += 1) {
    try { mkdirSync(lock); locked = true; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 90_000) rmSync(lock, { recursive: true, force: true });
        else await sleep(500);
      } catch (lockError) {
        if (lockError.code !== 'ENOENT') throw lockError;
      }
    }
  }
  if (!locked) throw new Error('另一次启动仍在进行，请稍后再打开。');
  try {
    let state = await inspectService(client);
    if ((state === 'ours' || state === 'outdated') && existsSync(pidFile)) {
      let record;
      try { record = JSON.parse(readFileSync(pidFile, 'utf8')); } catch { /* Ignore a damaged stale record. */ }
      if (record?.version && (record.version !== version || record.node !== node)) {
        let command = '';
        try { command = execFileSync('/bin/ps', ['-ww', '-p', String(record.pid), '-o', 'command='], { encoding: 'utf8' }); } catch { /* It may already have exited. */ }
        if (matchesTrackedCommand(record, command)) {
          process.kill(record.pid, 'SIGTERM');
          for (let attempt = 0; attempt < 30; attempt += 1) {
            await sleep(200);
            state = await inspectService(client);
            if (state === 'absent' || state === 'other') break;
          }
          if (state === 'ours') throw new Error('旧版服务仍在退出，请稍后重试。');
        }
      }
    }
    checkCompatibility(state);
    if (state === 'absent') {
      const stdout = openSync(join(logs, 'server.out.log'), 'a', 0o600);
      const stderr = openSync(join(logs, 'server.err.log'), 'a', 0o600);
      let startError;
      const child = spawn(node, [server], {
        cwd: resources, detached: true, stdio: ['ignore', stdout, stderr],
        env: { ...process.env, HOST: '127.0.0.1', PORT: '3777', APP_BASE_URL: baseUrl, DB_PATH: join(userData, 'bangumi-watch-planner.sqlite') }
      });
      closeSync(stdout); closeSync(stderr);
      child.on('error', (error) => { startError = error; });
      child.unref();
      if (child.pid) writeFileSync(pidFile, JSON.stringify({ pid: child.pid, node, server, version }), { mode: 0o600 });
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
        if (startError) throw startError;
        state = await inspectService(client);
        checkCompatibility(state);
        if (state === 'ours') break;
        if (child.exitCode !== null || child.signalCode) throw new Error('服务启动失败，请查看应用数据目录中的 logs/server.err.log。');
        await sleep(500);
      }
      if (state !== 'ours') throw new Error('服务未能启动，请查看应用数据目录中的 logs/server.err.log。');
    }
    execFileSync('/usr/bin/open', [baseUrl]);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  launch().catch((error) => {
    const message = `Bangumi Watch Planner 启动失败：${error.message}`;
    console.error(message);
    try {
      execFileSync('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display alert "Bangumi Watch Planner" message (item 1 of argv)', '-e', 'end run', message]);
    } catch { /* Preserve console diagnostics if the system UI is unavailable. */ }
    process.exitCode = 1;
  });
}
