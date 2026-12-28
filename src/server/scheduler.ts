import cron from 'node-cron';
import { createDailyNotificationSummary, shouldNotifyToday } from './reminders.js';
import { todayInShanghai } from '../shared/date.js';
import type { DashboardService } from './types.js';
import type { Notifier } from './notifier.js';
import type { Repository } from './db.js';

type SchedulerDeps = {
  dashboard: DashboardService;
  repository: Repository;
  notifier: Notifier;
  cronExpression: string;
  pollRss?: () => Promise<void>;
  notificationsEnabled: () => Promise<boolean>;
  clock?: () => Date;
};

export function startScheduler(deps: SchedulerDeps): { stop(): void } {
  const task = cron.schedule(
    deps.cronExpression,
    () => {
      void runReminderCheck(deps).catch(() => undefined);
    },
    { timezone: 'Asia/Shanghai' }
  );

  const pollRss = deps.pollRss;
  const rssTask = pollRss ? cron.schedule('*/5 * * * *', pollRss, { noOverlap: true }) : undefined;
  const recoveryTask = cron.schedule('*/10 * * * *', () => recoverSync(deps).catch(() => undefined), { noOverlap: true });

  return {
    stop() {
      task.stop();
      rssTask?.stop();
      recoveryTask.stop();
    }
  };
}

async function recoverSync({ repository, dashboard, clock }: SchedulerDeps): Promise<void> {
  if (await repository.getSetting('sync_retry_pending') !== 'true') return;
  const { state, completedAt } = dashboard.getSyncStatus();
  // An open page already triggers a check every minute.
  const now = clock?.().getTime() ?? Date.now();
  if (state === 'running' || (completedAt && now - Date.parse(completedAt) < 120_000)) return;
  await dashboard.syncNow('incremental');
}

export async function runReminderCheck(deps: Omit<SchedulerDeps, 'cronExpression'>): Promise<void> {
  await deps.dashboard.syncNow('full');
  if (!(await deps.notificationsEnabled())) return;

  const dashboard = await deps.dashboard.getDashboard();
  const today = todayInShanghai(deps.clock?.());
  const summary = createDailyNotificationSummary(dashboard.pendingEpisodes);
  if (!summary) return;

  const lastNotificationDate = await deps.repository.getLastNotificationDate();
  if (!shouldNotifyToday(lastNotificationDate, today)) return;

  await deps.notifier.notify(summary.title, summary.body);
  await deps.repository.setLastNotificationDate(today);
}
