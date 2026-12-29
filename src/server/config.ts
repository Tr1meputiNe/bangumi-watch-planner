import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import type { MediaLibrary } from '../shared/media.js';

export const DEFAULT_MANAGEMENT_CLIENTS = ['127.0.0.1', '::1'];

export type AppConfig = {
  managementClients: string[];
  clientId: string;
  clientSecret: string;
  baseUrl: string;
  host: string;
  port: number;
  dbPath: string;
  notificationsEnabled: boolean;
  reminderCron: string;
  userAgent: string;
  rss: { url: string; username: string; password: string; mediaRoot?: string; vlcRoot?: string; webdav?: MediaLibrary['webdav'] } | null;
};

export function loadConfig(cwd = process.cwd()): AppConfig {
  loadDotEnv(resolve(cwd, '.env.local'));
  loadDotEnv(resolve(cwd, '.env'));

  const baseUrl = process.env.APP_BASE_URL || 'http://127.0.0.1:3777';
  const { BWP_QB_RSS_URL: url, BWP_QB_RSS_USER: username, BWP_QB_RSS_PASSWORD: password } = process.env;
  const managementClients = process.env.BWP_QB_RSS_CLIENTS
    ? process.env.BWP_QB_RSS_CLIENTS.split(',').map(ip => ip.trim()).filter(Boolean)
    : DEFAULT_MANAGEMENT_CLIENTS;
  const webdav = getWebDavInfo(process.env.BWP_WEBDAV_URL, process.env.BWP_WEBDAV_USER);
  return {
    managementClients,
    rss: url && username && password ? { url, username, password, mediaRoot: process.env.BWP_MEDIA_ROOT || undefined,
      vlcRoot: process.env.BWP_VLC_ROOT || undefined, webdav } : null,
    clientId: process.env.BANGUMI_CLIENT_ID || '',
    clientSecret: process.env.BANGUMI_CLIENT_SECRET || '',
    baseUrl,
    host: process.env.HOST || '127.0.0.1',
    port: Number(process.env.PORT || '3777'),
    dbPath: resolve(cwd, process.env.DB_PATH || './data/bangumi-watch-planner.sqlite'),
    notificationsEnabled: (process.env.NOTIFICATIONS_ENABLED || 'true') === 'true',
    reminderCron: process.env.REMINDER_CRON || '0 20 * * *',
    userAgent: process.env.BANGUMI_USER_AGENT || 'a27/bangumi-watch-planner/1.0.0'
  };
}

// Only advertise a server address. Embedded credentials must never enter an API response.
function getWebDavInfo(value?: string, username?: string) {
  if (!value || !username || !URL.canParse(value)) return;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return;
  return { url: url.href, username };
}

function loadDotEnv(path: string): void {
  if (!existsSync(path)) return;

  for (const [key, value] of Object.entries(parseEnv(readFileSync(path, 'utf8')))) {
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}
