import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildApp } from './app.js';
import { createBangumiClient } from './bangumi-client.js';
import { loadConfig } from './config.js';
import { createDashboardService } from './dashboard.js';
import { createRepository } from './db.js';
import { createTokenStore } from './keychain.js';
import { getRuntimePlatform, isBackgroundServiceInstalled } from './launch-agent.js';
import { createSystemNotifier } from './notifier.js';
import { createOAuthManager } from './oauth.js';
import { createQbRssClient, createRssDownloads } from './rss-downloads.js';
import { createMikanLookup } from './mikan.js';
import { createMediaLibrary } from './media.js';
import { startScheduler } from './scheduler.js';
import { syncAnimeCollections } from './sync.js';

const config = loadConfig();
const apiToken = randomBytes(32).toString('base64url');
const repository = createRepository(config.dbPath);
const tokenStore = createTokenStore();

const auth = createOAuthManager({
  clientId: config.clientId,
  clientSecret: config.clientSecret,
  baseUrl: config.baseUrl,
  getCredentials: async () => ({
    clientId: (await repository.getSetting('oauth_client_id')) ?? '',
    clientSecret: (await repository.getSetting('oauth_client_secret')) ?? ''
  }),
  settings: {
    get: (key) => repository.getSetting(key),
    set: (key, value) => repository.setSetting(key, value)
  },
  tokenStore,
  getLaunchAgentInstalled: isBackgroundServiceInstalled,
  notificationsEnabled: async () => config.notificationsEnabled,
  runtimePlatform: getRuntimePlatform()
});

const client = createBangumiClient({
  // The durable queue handles retries for user writes.
  writeMaxRetries: 0,
  getAccessToken: () => auth.getAccessToken(),
  onUnauthorized: async (token) => { await auth.invalidateAccessToken?.(token); },
  userAgent: config.userAgent
});

const calibrationKey = 'sync_calibration_weekly_v2';
const dashboard = createDashboardService({
  auth,
  client,
  repository,
  async syncCollections(input) {
    const result = await syncAnimeCollections(input);
    // A full sync after login or recovery also satisfies this upgrade's calibration.
    if (result.mode === 'full' && !result.subjectsFailed && !input.protectedSubjectIds?.size) {
      await repository.setSetting(calibrationKey, new Date().toISOString());
    }
    return result;
  }
});
const staticRoot = resolve(process.cwd(), 'dist/client');

const rss = (() => {
  if (!config.rss) return undefined;
  try {
    const qb = createQbRssClient(config.rss);
    const downloads = createRssDownloads(repository, qb);
    const media = config.rss.mediaRoot ? createMediaLibrary(repository, qb, {
      root: config.rss.mediaRoot, vlcRoot: config.rss.vlcRoot, webdav: config.rss.webdav,
      forgetEpisode: downloads.forgetEpisode
    }) : undefined;
    return {
      downloads, media, lookup: createMikanLookup(repository),
      authority: config.host.startsWith('100.') ? `${config.host}:${config.port}` : undefined
    };
  } catch {
    process.stderr.write('Watch Planner RSS: qBittorrent 转发地址配置无效\n');
    return undefined;
  }
})();
const app = buildApp({
  managementClients: config.managementClients,
  rss,
  auth,
  dashboard,
  settings: {
    async saveOAuthConfig({ clientId, clientSecret }) {
      await repository.setSetting('oauth_client_id', clientId);
      await repository.setSetting('oauth_client_secret', clientSecret);
    }
  },
  // In development Vite serves the current UI, even when a previous dist/ is present.
  staticRoot: !process.argv.includes('--api-only') && existsSync(staticRoot) ? staticRoot : null,
  logger: true,
  apiToken,
  afterOAuthUserLoaded: async () => {
    const me = await client.getMe();
    await repository.setSetting('username', me.username);
    await repository.setSetting('nickname', me.nickname);
  }
});

async function start() {
  // A second instance that cannot bind must not replay writes or send reminders.
  await app.listen({ host: config.host, port: config.port });
  if (config.rss?.vlcRoot && rss?.media) {
    const refreshVlc = () => void rss.media!.list().catch(() => app.log.warn('共享目录暂时无法刷新。'));
    refreshVlc();
    setInterval(refreshVlc, 60_000).unref();
  }
  startScheduler({
    dashboard,
    repository,
    notifier: createSystemNotifier(),
    cronExpression: config.reminderCron,
    pollRss: rss ? () => rss.downloads.poll().catch(() => app.log.warn('Watch Planner RSS: qBittorrent 本轮下载检查失败')) : undefined,
    notificationsEnabled: async () => config.notificationsEnabled
  });
  dashboard.resumePendingOperations();

  void auth.getAuthStatus().then(async (status) => {
    if (!status.authenticated || await repository.getSetting(calibrationKey)) return;
    await dashboard.syncNow('full');
  }).catch(() => undefined);
}

void start().catch(async (error) => {
  app.log.error(error);
  process.exitCode = 1;
  await app.close();
  repository.close();
});
