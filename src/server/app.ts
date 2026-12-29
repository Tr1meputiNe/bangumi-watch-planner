import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { DEFAULT_MANAGEMENT_CLIENTS } from './config.js';
import { z } from 'zod';
import { isValidAirTime, isValidDate } from '../shared/date.js';
import type { MediaService } from './media.js';
import type { MikanResult } from './mikan.js';
import { registerMedia } from './media-routes.js';
import { seasonMatchInput } from './season-matches.js';
import fastifyStatic from '@fastify/static';
import { unavailableRss, type RssDownloads } from './rss-downloads.js';
import { createCoverImageLoader, type CoverImageLoader } from './cover-images.js';
import type { DashboardService, OAuthConfigInput, OAuthManager, SettingsService } from './types.js';

type AppDeps = {
  auth: OAuthManager;
  dashboard: DashboardService;
  settings?: SettingsService;
  staticRoot: string | null;
  afterOAuthUserLoaded?: () => Promise<void>;
  logger?: boolean;
  apiToken?: string | null;
  managementClients?: string[];
  coverImages?: CoverImageLoader;
  rss?: {
    downloads: RssDownloads;
    media?: MediaService;
    lookup?: (subjectId: number) => Promise<MikanResult>;
    authority?: string;
  };
};

const API_TOKEN_COOKIE = 'bwp_token';
const airTime = z.string().trim().refine(isValidAirTime);
const broadcastOverride = z.union([
  z.strictObject({ airWeekday: z.number().int().min(1).max(7), airTime }),
  z.strictObject({ airDate: z.string().trim().refine(isValidDate), airTime, dateShiftDays: z.number().int().min(-366).max(366) })
]);

export function buildApp({
  auth, dashboard, settings, staticRoot, afterOAuthUserLoaded, logger = false, apiToken = null,
  coverImages = createCoverImageLoader(), rss, managementClients = DEFAULT_MANAGEMENT_CLIENTS
}: AppDeps) {
  const page = staticRoot ? loadClientPage(staticRoot) : null;
  const canManage = (ip: string) => managementClients.includes(ip.replace(/^::ffff:/, ''));
  async function requireManager(request: FastifyRequest, reply: FastifyReply) {
    if (!canManage(request.ip)) {
      return reply.code(403).send({ error: '请在管理设备上修改 Bangumi 连接。' });
    }
  }

  const app = fastify({ logger: logger ? {
    serializers: { req: (req: { method: string; url: string }) => ({ method: req.method, url: req.url.split('?', 1)[0] }) }
  } : false });

  app.get<{ Querystring: { url?: string } }>('/api/images/cover', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const image = await coverImages(request.query.url ?? '');
    return reply.header('cache-control', 'public, max-age=86400')
      .header('x-content-type-options', 'nosniff')
      .type(image.contentType).send(image.data);
  });

  app.addHook('preHandler', async (request, reply) => {
    if (rss && (request.url.startsWith('/api/media') || /^\/api\/subjects\/\d+\/(?:mikan|rss)/.test(request.url))) {
      const origin = request.headers.origin;
      if ((rss.authority && request.host !== rss.authority) ||
          (origin && origin !== `${request.protocol}://${request.host}`)) {
        return reply.code(403).send({ error: '请从 Planner 本站访问。' });
      }
    }
    if (!request.url.startsWith('/api/')) return;
    const writing = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method);
    const headerToken = request.headers['x-bwp-token'];
    const clientBuild = request.headers['x-bwp-build'];
    // Old browser tabs share the new session cookie but do not send a build ID.
    const browserWrite = writing && request.headers.origin && headerToken !== apiToken;
    if (page?.buildId && (clientBuild || browserWrite) && clientBuild !== page.buildId) {
      return reply.code(409).send({ error: '后台服务已更新，请刷新页面后重试。' });
    }
    if (!apiToken) return;
    if (request.url.startsWith('/api/events')) {
      if (parseCookieValue(request.headers.cookie, API_TOKEN_COOKIE) !== apiToken) {
        return reply.code(403).send({ error: 'Invalid local API token' });
      }
      return;
    }
    if (!writing) return;

    const cookieToken = parseCookieValue(request.headers.cookie, API_TOKEN_COOKIE);
    if (headerToken !== apiToken && cookieToken !== apiToken) {
      return reply.code(403).send({ error: 'Invalid local API token' });
    }
  });

  app.get('/api/auth/status', async (request, reply) => {
    reply.header('x-bwp-app', 'bangumi-watch-planner').header('cache-control', 'private, no-store');
    if (page) reply.header('x-bwp-client', page.digest);
    const status = await auth.getAuthStatus();
    const canManageAccount = canManage(request.ip);
    if (apiToken) {
      reply.header('set-cookie', serializeLocalApiTokenCookie(apiToken));
    }
    return {
      ...status, canManageAccount, buildId: page?.buildId,
      ...(!canManageAccount && { oauthClientId: undefined, callbackUrl: undefined })
    };
  });

  app.get('/auth/login', { onRequest: requireManager }, async (_request, reply) => {
    const url = await auth.createAuthorizationUrl();
    return reply.redirect(url.toString());
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>('/auth/callback', { onRequest: requireManager }, async (request, reply) => {
    const { code, state, error } = request.query;
    if (error) {
      const message = error === 'invalid_scope'
        ? 'Bangumi 拒绝授权：请求了不支持的权限。请返回首页重新登录。'
        : 'Bangumi 授权失败，请返回首页重新登录。';
      return reply.code(400).type('text/plain').send(message);
    }
    if (!code && !state) return reply.redirect('/');
    if (!code || !state) {
      return reply.code(400).type('text/plain').send('Bangumi 登录链接不完整，请返回首页重新登录。');
    }

    try {
      await auth.handleCallback(code, state);
    } catch (error) {
      const status = await auth.getAuthStatus().catch(() => null);
      if (status?.authenticated) {
        return reply.redirect('/');
      }
      throw error;
    }
    await afterOAuthUserLoaded?.();
    dashboard.startSync('full');
    return reply.redirect('/');
  });

  app.post('/api/sync', async (_request, reply) => reply.code(202).send(dashboard.startSync()));
  app.post('/api/sync/full', async (_request, reply) => reply.code(202).send(dashboard.startSync('full')));
  app.get('/api/sync/status', async () => dashboard.getSyncStatus());
  app.get('/api/sync/diagnostics', async () => dashboard.getSyncDiagnostics());
  app.get('/api/events', async (request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive'
    });
    reply.raw.write('event: ready\ndata: {}\n\n');
    const unsubscribe = dashboard.subscribe((event) => {
      reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    });
    const heartbeat = setInterval(() => reply.raw.write(': keepalive\n\n'), 25_000);
    request.raw.once('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });
  app.get('/api/dashboard', async () => dashboard.getDashboard());
  app.post<{ Params: { operationId: string } }>('/api/operations/:operationId/retry', async (request, reply) => {
    await dashboard.retryOperation(parsePositiveInteger(request.params.operationId));
    return reply.code(202).send({ queued: true });
  });
  app.delete<{ Params: { operationId: string } }>('/api/operations/:operationId', async (request, reply) => {
    await dashboard.dismissFailedOperation(parsePositiveInteger(request.params.operationId));
    return reply.code(204).send();
  });
  app.get<{ Params: { subjectId: string } }>('/api/subjects/:subjectId/episodes', async (request) => ({
    episodes: await dashboard.getSubjectEpisodes(parsePositiveInteger(request.params.subjectId))
  }));
  registerMedia(app, {
    media: rss?.media, canManage,
    authenticated: request => !apiToken || parseCookieValue(request.headers.cookie, API_TOKEN_COOKIE) === apiToken
      || request.headers['x-bwp-token'] === apiToken
  });
  app.get<{ Params: { subjectId: string } }>('/api/subjects/:subjectId/mikan', async (request, reply) => {
    if (!rss?.lookup || !canManage(request.ip)) return reply.code(403).send({ error: '此连接未启用蜜柑匹配。' });
    return rss.lookup(parsePositiveInteger(request.params.subjectId));
  });
  app.get<{ Params: { subjectId: string } }>('/api/subjects/:subjectId/rss', async (request) => {
    if (!rss || !canManage(request.ip)) return unavailableRss;
    return rss.downloads.get(parsePositiveInteger(request.params.subjectId));
  });
  app.put<{ Params: { subjectId: string } }>('/api/subjects/:subjectId/rss', async (request, reply) => {
    if (!rss || !canManage(request.ip)) return reply.code(403).send({ error: '此连接未启用 RSS 管理。' });
    const subjectId = parsePositiveInteger(request.params.subjectId);
    const result = await rss.downloads.save(subjectId, request.body);
    if (result.binding?.enabled && result.binding.backfill) {
      // Give qB time to populate a newly added feed. The scheduler retries later.
      const check = () => void rss.downloads.poll(subjectId).catch(() => app.log.warn('RSS 补齐未看集数失败，将在下轮检查时重试。'));
      if (result.items.length) check();
      else setTimeout(check, 3000).unref();
    }
    return result;
  });
  app.post<{ Params: { subjectId: string }; Body: { articleId?: unknown } }>(
    '/api/subjects/:subjectId/rss/download', async (request, reply) => {
      if (!rss || !canManage(request.ip)) return reply.code(403).send({ error: '此连接未启用 RSS 管理。' });
      const receipt = await rss.downloads.download(parsePositiveInteger(request.params.subjectId), request.body?.articleId);
      if (receipt === 'pending') return reply.code(202).send({ pending: true });
      return reply.code(204).send();
    }
  );
  app.post<{ Params: { subjectId: string }; Body: { url?: unknown; episodeId?: unknown; articleId?: unknown } }>(
    '/api/subjects/:subjectId/rss/recheck', async (request, reply) => {
      if (!rss || !canManage(request.ip)) return reply.code(403).send({ error: '此连接未启用 RSS 管理。' });
      await rss.downloads.recheck(parsePositiveInteger(request.params.subjectId),
        parseFeedUrl(request.body?.url), request.body?.episodeId, request.body?.articleId);
      return reply.code(204).send();
    }
  );
  app.post<{ Params: { subjectId: string }; Body: { url?: unknown; episodeId?: unknown } }>(
    '/api/subjects/:subjectId/rss/download-episode', async (request, reply) => {
      if (!rss || !canManage(request.ip)) return reply.code(403).send({ error: '此连接未启用 RSS 管理。' });
      return rss.downloads.downloadEpisode(parsePositiveInteger(request.params.subjectId),
        parseFeedUrl(request.body?.url), request.body?.episodeId);
    }
  );
  app.post<{ Params: { subjectId: string }; Body: { url?: unknown } }>(
    '/api/subjects/:subjectId/rss/download-all', async (request, reply) => {
      if (!rss || !canManage(request.ip)) return reply.code(403).send({ error: '此连接未启用 RSS 管理。' });
      return rss.downloads.downloadAll(parsePositiveInteger(request.params.subjectId), parseFeedUrl(request.body?.url));
    }
  );
  app.get('/api/backlog', async (request, reply) => {
    reply.header('Vary', 'X-BWP-View, X-BWP-Keep').header('Cache-Control', 'private, no-store');
    if (request.headers['x-bwp-view'] !== 'today') return dashboard.getBacklog();
    const keep = request.headers['x-bwp-keep'];
    const ids = typeof keep === 'string' ? keep.split(',') : [];
    if (ids.length > 4) return reply.code(400).send({ error: '最多保留四部最近观看的动画。' });
    return dashboard.getTodayBacklog(ids.map(id => parsePositiveInteger(id)));
  });
  app.get('/api/held', async () => dashboard.getHeldSubjects());
  app.get<{ Querystring: { q?: string; year?: string } }>('/api/wishlist', async (request) =>
    dashboard.getWishlist(request.query.q ?? '', parseWishlistYear(request.query.year))
  );
  app.get('/api/calendar', async () => dashboard.getCalendar());
  app.get<{ Querystring: { subjectId?: string } }>('/api/upcoming-season/match', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    return dashboard.getAnimeSubject(parsePositiveInteger(request.query.subjectId, 'Bangumi 番号须为正整数，例如 718694。'));
  });
  app.put('/api/upcoming-season/match', async (request, reply) => {
    const match = seasonMatchInput.safeParse(request.body);
    if (!match.success) return reply.code(400).send({ error: '请核对季度、片名和 Bangumi 条目编号。' });
    await dashboard.saveSeasonMatch(match.data);
    return reply.code(204).send();
  });
  app.get<{ Querystring: { offset?: string } }>('/api/upcoming-season', async (request, reply) => {
    const { offset = '1' } = request.query;
    if (offset === '-1') return dashboard.getUpcomingSeason(-1);
    if (offset === '0') return dashboard.getUpcomingSeason(0);
    if (offset === '1') return dashboard.getUpcomingSeason(1);
    if (offset === '2') return dashboard.getUpcomingSeason(2);
    return reply.code(400).send({ error: '季度超出可浏览范围' });
  });
  app.put<{ Params: { subjectId: string } }>('/api/broadcast-overrides/:subjectId', async (request, reply) => {
    const correction = broadcastOverride.safeParse(request.body);
    if (!correction.success) return reply.code(400).send({ error: '请核对播出星期和北京时间。' });
    await dashboard.saveBroadcastOverride({
      subjectId: parsePositiveInteger(request.params.subjectId),
      ...correction.data
    });
    return reply.code(204).send();
  });
  app.delete<{ Params: { subjectId: string } }>('/api/broadcast-overrides/:subjectId', async (request, reply) => {
    await dashboard.deleteBroadcastOverride(parsePositiveInteger(request.params.subjectId));
    return reply.code(204).send();
  });
  app.get<{ Querystring: { q?: string } }>('/api/search/anime', async (request) => ({
    results: await dashboard.searchAnimeSubjects(request.query.q ?? '')
  }));

  app.post<{ Body: OAuthConfigInput }>('/api/settings/oauth', { onRequest: requireManager }, async (request, reply) => {
    if (!request.body?.clientId?.trim() || !request.body?.clientSecret?.trim()) {
      return reply.code(400).send({ error: 'Bangumi App ID and App Secret are required' });
    }
    if (!settings) {
      return reply.code(500).send({ error: 'Settings service is not available' });
    }
    await settings.saveOAuthConfig({
      clientId: request.body.clientId.trim(),
      clientSecret: request.body.clientSecret.trim()
    });
    return reply.code(204).send();
  });

  app.post<{ Body: { accessToken: string } }>('/api/settings/token', {
    onRequest: requireManager,
    bodyLimit: 4096,
    schema: { body: { type: 'object', required: ['accessToken'], additionalProperties: false,
      properties: { accessToken: { type: 'string', minLength: 8, maxLength: 2048 } } } }
  }, async (request, reply) => {
    if (!auth.setPersonalAccessToken) return reply.code(503).send({ error: '个人令牌登录暂不可用' });
    await auth.setPersonalAccessToken(request.body.accessToken);
    dashboard.startSync('full');
    return reply.code(204).send();
  });

  app.post<{ Params: { episodeId: string } }>('/api/episodes/:episodeId/watched', async (request, reply) => {
    await dashboard.markEpisodeWatched(parsePositiveInteger(request.params.episodeId));
    return reply.code(204).send();
  });

  app.post<{ Params: { episodeId: string } }>('/api/episodes/:episodeId/unwatched', async (request, reply) => {
    await dashboard.markEpisodeUnwatched(parsePositiveInteger(request.params.episodeId));
    return reply.code(204).send();
  });

  app.post<{ Params: { subjectId: string }; Body: { episodeId?: number; includeChanges?: boolean } }>('/api/subjects/:subjectId/watched-through', async (request, reply) => {
    const episodeIds = await dashboard.markSubjectEpisodesWatchedThrough(
      parsePositiveInteger(request.params.subjectId),
      parsePositiveInteger(String(request.body?.episodeId ?? ''))
    );
    if (request.body?.includeChanges === true) return { episodeIds };
    return reply.code(204).send();
  });

  app.post<{ Params: { subjectId: string }; Body: { episodeIds?: number[] } }>('/api/subjects/:subjectId/unwatched', async (request, reply) => {
    const episodeIds = request.body?.episodeIds;
    if (!Array.isArray(episodeIds) || !episodeIds.length || episodeIds.some(id => !Number.isSafeInteger(id) || id <= 0)) {
      return reply.code(400).send({ error: '请提供有效的集数列表' });
    }
    await dashboard.markSubjectEpisodesUnwatched(parsePositiveInteger(request.params.subjectId), episodeIds);
    return reply.code(204).send();
  });

  app.post<{ Params: { subjectId: string } }>('/api/subjects/:subjectId/watching', async (request, reply) =>
    reply.code(202).send(await dashboard.addSubjectToWatching(parsePositiveInteger(request.params.subjectId)))
  );

  app.post<{ Params: { subjectId: string } }>('/api/subjects/:subjectId/wishlist', async (request, reply) =>
    reply.code(202).send(await dashboard.addSubjectToWishlist(parsePositiveInteger(request.params.subjectId)))
  );

  app.post<{ Params: { subjectId: string } }>('/api/upcoming-season/:subjectId/wishlist', async (request, reply) =>
    reply.code(202).send(await dashboard.addUpcomingToWishlist(parsePositiveInteger(request.params.subjectId)))
  );

  app.post<{ Params: { subjectId: string } }>('/api/subjects/:subjectId/start', async (request, reply) =>
    reply.code(202).send(await dashboard.startSubject(parsePositiveInteger(request.params.subjectId)))
  );

  app.post<{ Params: { subjectId: string } }>('/api/subjects/:subjectId/hold', async (request, reply) => {
    await dashboard.holdSubject(parsePositiveInteger(request.params.subjectId));
    return reply.code(204).send();
  });

  app.post<{ Params: { subjectId: string } }>('/api/subjects/:subjectId/resume', async (request, reply) => {
    await dashboard.resumeHeldSubject(parsePositiveInteger(request.params.subjectId));
    return reply.code(204).send();
  });

  app.post<{ Params: { subjectId: string } }>('/api/subjects/:subjectId/drop', async (request, reply) => {
    await dashboard.dropSubject(parsePositiveInteger(request.params.subjectId));
    return reply.code(204).send();
  });

  app.post<{ Params: { subjectId: string } }>('/api/backlog/:subjectId/pause', async (request, reply) => {
    await dashboard.pauseBacklogSubject(parsePositiveInteger(request.params.subjectId));
    return reply.code(204).send();
  });

  app.post<{ Params: { subjectId: string } }>('/api/backlog/:subjectId/resume', async (request, reply) => {
    await dashboard.resumeBacklogSubject(parsePositiveInteger(request.params.subjectId));
    return reply.code(204).send();
  });

  app.post<{ Params: { subjectId: string } }>('/api/backlog/:subjectId/complete', async (request, reply) => {
    await dashboard.completeBacklogSubject(parsePositiveInteger(request.params.subjectId));
    return reply.code(204).send();
  });

  app.post<{ Params: { episodeId: string } }>('/api/backlog/tasks/:episodeId/swap', async (request, reply) => {
    await dashboard.swapBacklogTask(parsePositiveInteger(request.params.episodeId));
    return reply.code(204).send();
  });

  app.post('/api/backlog/today/skip', async (_request, reply) => {
    await dashboard.skipBacklogToday();
    return reply.code(204).send();
  });

  app.post('/api/backlog/today/replan', async (_request, reply) => {
    await dashboard.replanBacklogToday();
    return reply.code(204).send();
  });

  app.post<{ Params: { episodeId: string } }>('/api/reminders/:episodeId/dismiss', async (request, reply) => {
    await dashboard.dismissEpisode(parsePositiveInteger(request.params.episodeId));
    return reply.code(204).send();
  });

  app.post<{ Params: { episodeId: string } }>('/api/reminders/:episodeId/tomorrow', async (request, reply) => {
    await dashboard.snoozeEpisodeUntilTomorrow(parsePositiveInteger(request.params.episodeId));
    return reply.code(204).send();
  });

  app.setErrorHandler((error, _request, reply) => {
    app.log.error(error);
    const typedError = error as Error & { expose?: boolean; statusCode?: number };
    const statusCode = typedError.statusCode && typedError.statusCode >= 400 ? typedError.statusCode : 500;
    const message = statusCode >= 500 && !typedError.expose ? '服务器处理失败，请稍后重试' : typedError.message;
    return reply.code(statusCode).send({ error: message });
  });

  if (staticRoot && page) {
    app.get('/', page.serve);
    app.get('/index.html', page.serve);
    void app.register(fastifyStatic, {
      root: staticRoot,
      prefix: '/'
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith('/api/')) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return page.serve(request, reply);
    });
  }

  return app;
}

// Keep the executable and the client it started with paired across in-place upgrades.
function loadClientPage(root: string) {
  const file = join(root, 'index.html');
  const html = readFileSync(file);
  return {
    digest: createHash('sha256').update(html).digest('hex'),
    buildId: html.toString().match(/<meta name="bwp-build" content="([0-9a-f]{64})"/)?.[1],
    async serve(_request: FastifyRequest, reply: FastifyReply) {
      reply.header('cache-control', 'no-store');
      const current = await readFile(file).catch(() => null);
      if (!current?.equals(html)) {
        return reply.code(503).type('text/plain; charset=utf-8').send('应用文件已变更，请先退出后台服务，重新启动 Bangumi Watch Planner。');
      }
      return reply.type('text/html; charset=utf-8').send(html);
    }
  };
}

function parseFeedUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) {
    throw Object.assign(new Error('请先确认已保存的 RSS 链接。'), { statusCode: 400 });
  }
  return value;
}

function parsePositiveInteger(value: unknown, message = 'Id must be a positive integer'): number {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw Object.assign(new Error(message), { statusCode: 400 });
  }
  return Number(value);
}

function parseWishlistYear(value: string | undefined): number | null | 'unknown' {
  if (!value || value === 'all') return null;
  if (value === 'unknown') return 'unknown';
  if (!/^\d{4}$/.test(value)) {
    throw Object.assign(new Error('Year must be all, unknown, or a four-digit year'), { statusCode: 400 });
  }
  return Number(value);
}

function serializeLocalApiTokenCookie(token: string): string {
  return `${API_TOKEN_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict`;
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) {
    return null;
  }
  for (const rawCookie of cookieHeader.split(';')) {
    const [rawName, ...rawValueParts] = rawCookie.trim().split('=');
    if (rawName !== name) {
      continue;
    }
    const rawValue = rawValueParts.join('=');
    try {
      return decodeURIComponent(rawValue);
    } catch {
      return rawValue;
    }
  }
  return null;
}
