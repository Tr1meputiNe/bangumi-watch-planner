import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { MediaService } from './media.js';

type FileRequest = { Params: { id: string } };
type MediaAccess = {
  media?: MediaService;
  canManage(ip: string): boolean;
  authenticated(request: FastifyRequest): boolean;
};

function range(value: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || !(match[1] || match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end) return { start, end };
}

export function registerMedia(app: FastifyInstance, { media, canManage, authenticated }: MediaAccess) {
  type Playlist = { id: string; episode: number }[];
  const tickets = new Map<string, { id: string; ip: string; expires: number; playlist?: Playlist }>();
  function access(request: FastifyRequest, id?: string) {
    const key = (request.query as { ticket?: string }).ticket;
    const token = key && tickets.get(key);
    const validLink = id && token && token.ip === request.ip && token.expires > Date.now()
      && (token.id === id || token.playlist?.some(item => item.id === id));
    if (!media || (!validLink && !authenticated(request))) {
      throw Object.assign(new Error('此连接没有文件访问权限。'), { statusCode: 403 });
    }
    return media;
  }

  app.get('/api/media', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!media) return { available: false, online: false, files: [] };
    const library = await access(request).list();
    if (canManage(request.ip)) return { ...library, canManage: true };
    // A player needs completed files, never qB task IDs or the separate WebDAV account.
    return {
      available: library.available, online: library.online, canManage: false,
      files: library.files.filter(file => file.ready).map(file => ({ ...file, webdavPath: undefined }))
    };
  });

  app.delete<FileRequest>('/api/media/:id', async (request, reply) => {
    if (!canManage(request.ip)) return reply.code(403).send({ error: '此连接没有移除文件的权限。' });
    await access(request).trash(request.params.id);
    for (const [key, ticket] of tickets) {
      if (ticket.id === request.params.id || ticket.playlist?.some(item => item.id === request.params.id)) tickets.delete(key);
    }
    return reply.code(204).send();
  });

  app.post<FileRequest>('/api/media/:id/link', async (request, reply) => {
    const { id } = request.params;
    const library = access(request);
    const { handle } = await library.open(id);
    await handle.close();
    let playlist: Playlist | undefined;
    if ((request.query as { series?: string }).series === '1') {
      const { files } = await library.list();
      const first = files.find(file => file.ready && file.id === id);
      if (!first) return reply.code(404).send({ error: '请刷新片库后再试。' });
      // Keep the requested version and use the library's first ready file for each other episode.
      const byEpisode = new Map([[first.episodeId, first]]);
      for (const file of files) {
        if (file.ready && file.subjectId === first.subjectId && !byEpisode.has(file.episodeId)) {
          byEpisode.set(file.episodeId, file);
        }
      }
      playlist = [...byEpisode.values()].map(({ id, episode }) => ({ id, episode })).sort((a, b) => a.episode - b.episode);
    }
    const now = Date.now();
    for (const [key, ticket] of tickets) if (ticket.expires <= now) tickets.delete(key);
    if (tickets.size >= 256) tickets.delete(tickets.keys().next().value!);
    const key = randomBytes(32).toString('base64url');
    tickets.set(key, { id, playlist, ip: request.ip, expires: now + 4 * 3600_000 });
    reply.header('Cache-Control', 'no-store');
    const path = playlist ? 'playlist.m3u' : 'stream';
    return { url: `${request.protocol}://${request.host}/api/media/${id}/${path}?ticket=${key}` };
  });

  app.get<FileRequest>('/api/media/:id/playlist.m3u', { logLevel: 'silent' }, async (request, reply) => {
    const { id } = request.params;
    access(request, id);
    const key = (request.query as { ticket: string }).ticket;
    const ticket = tickets.get(key);
    if (!ticket?.playlist || ticket.id !== id || ticket.ip !== request.ip || ticket.expires <= Date.now()) {
      return reply.code(403).send({ error: '连播链接已失效。' });
    }
    const lines = ticket.playlist.map(item =>
      `#EXTINF:-1,第 ${item.episode} 集\n${request.protocol}://${request.host}/api/media/${item.id}/stream?ticket=${key}`);
    return reply.type('audio/x-mpegurl; charset=utf-8').header('cache-control', 'private, no-store')
      .send('#EXTM3U\n' + lines.join('\n') + '\n');
  });

  // Register HEAD explicitly. Fastify's generated handler rewrites empty responses to length 0.
  app.route<FileRequest>({
    method: ['GET', 'HEAD'], url: '/api/media/:id/stream', exposeHeadRoute: false, logLevel: 'silent',
    async handler(request, reply) {
      const { id } = request.params;
      const library = access(request, id);
      const { format, download } = request.query as { format?: string; download?: string };
      if (format !== undefined) return reply.code(400).send({ error: '仅支持原始文件。' });
      if (download === '1' && !canManage(request.ip)) return reply.code(403).send({ error: '此连接没有保存原文件的权限。' });
      const { handle, size, type, filename } = await library.open(id);
      if (download === '1') {
        const safeName = encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
        const extension = filename.match(/\.[a-z0-9]{1,5}$/i)?.[0] ?? '';
        reply.header('content-disposition', `attachment; filename="episode${extension}"; filename*=UTF-8''${safeName}`);
      }
      const bytes = request.headers.range;
      const part = bytes ? range(bytes, size) : undefined;
      reply.type(type).header('accept-ranges', 'bytes').header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer');
      if (bytes && !part) {
        await handle.close();
        return reply.code(416).header('content-range', 'bytes */' + size).send();
      }
      if (part) reply.code(206).header('content-range', `bytes ${part.start}-${part.end}/${size}`);
      reply.header('content-length', part ? part.end - part.start + 1 : size);
      if (request.method === 'HEAD') {
        await handle.close();
        return reply.send();
      }
      return reply.send(handle.createReadStream(part));
    }
  });
}
