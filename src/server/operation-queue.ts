import { BangumiApiError } from './bangumi-client.js';
import type { Repository } from './db.js';
import type { PendingOperation, PendingOperationKind } from './types.js';

// Expiry pauses automatic submission, including edits still waiting behind an earlier write.
const OUTAGE_WINDOW_MS = 24 * 60 * 60_000;

export function isTemporaryOutage(error: unknown): error is BangumiApiError {
  return error instanceof BangumiApiError && (error.kind === 'timeout' || error.kind === 'network' ||
    (error.kind === 'http' && (error.statusCode === 429 || error.statusCode >= 500)));
}

type QueueInput = {
  resourceKey: string;
  kind: PendingOperationKind;
  payload: string;
  rollback: string;
};

type OperationQueueDeps = {
  repository: Pick<Repository,
    | 'enqueueOperation'
    | 'getNextOperation'
    | 'markOperationAttempt'
    | 'rescheduleOperation'
    | 'retryOperation'
    | 'completeOperation'
    | 'failOperation'>;
  execute(operation: PendingOperation): Promise<void>;
  onDeferred?(operation: PendingOperation, error: BangumiApiError): Promise<void> | void;
  onComplete?(operation: PendingOperation): Promise<void> | void;
  onFailed?(operation: PendingOperation, error: string): Promise<void> | void;
  clock?: () => Date;
  delay?: (milliseconds: number) => Promise<void>;
};

export function createOperationQueue({
  repository,
  execute,
  onDeferred,
  onComplete,
  onFailed,
  clock = () => new Date(),
  delay
}: OperationQueueDeps) {
  let running: Promise<void> | null = null;
  let rerun = false;
  const deferred = new Map<string, number>();
  let wake: (() => void) | undefined;

  function kick(): void {
    if (running) {
      rerun = true;
      wake?.();
      return;
    }
    running = processOperations().finally(() => {
      running = null;
      if (rerun) {
        rerun = false;
        kick();
      }
    });
    void running.catch(() => undefined);
  }

  // Defer the entire subject so a newer undo cannot pass its earlier write.
  async function nextReady(): Promise<PendingOperation | null> {
    while (deferred.size) {
      const now = clock().getTime();
      for (const [key, until] of deferred) if (until <= now) deferred.delete(key);
      const ready = await repository.getNextOperation([...deferred.keys()]);
      if (ready || !deferred.size) return ready;
      const ms = Math.min(...deferred.values()) - now;
      if (delay) {
        await delay(ms);
      } else {
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, ms);
          wake = () => { clearTimeout(timer); resolve(); };
        });
        wake = undefined;
      }
    }
    return repository.getNextOperation();
  }

  async function processOperations(): Promise<void> {
    let shortRetryUntil = 0;
    let currentId: number | undefined;
    for (let operation = await nextReady(); operation; operation = await nextReady()) {
      const now = clock();
      if (currentId !== operation.id) {
        currentId = operation.id;
        shortRetryUntil = now.getTime() + 60_000;
      }
      if (now.toISOString() >= operation.retryUntil) {
        await stopRetrying(operation, operation.lastError ?? '操作重试超时', true);
        continue;
      }

      await repository.markOperationAttempt(operation.id, now.toISOString());
      try {
        await execute(operation);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failedAt = clock();
        const outage = isTemporaryOutage(error);
        const deadline = Date.parse(operation.retryUntil);
        if (failedAt.getTime() >= deadline ||
            (!outage && (error instanceof BangumiApiError || failedAt.getTime() >= shortRetryUntil))) {
          await stopRetrying(operation, message, outage);
          continue;
        }
        await repository.rescheduleOperation(operation.id, message, failedAt.toISOString());
        if (outage) {
          try {
            await onDeferred?.(operation, error);
          } catch (callbackError) {
            console.error('Operation deferral callback failed', callbackError);
          }
        }
        const backoff = outage
          ? Math.min(300_000, 10_000 * 2 ** Math.min(operation.attempts, 5))
          : 500 * 2 ** Math.min(operation.attempts, 3);
        const until = Math.min(failedAt.getTime() + backoff, deadline);
        if (outage && error.statusCode !== 429) {
          deferred.set(operation.resourceKey, until);
          continue;
        }
        // A rate limit applies to the whole account, including new edits.
        await (delay ?? wait)(until - failedAt.getTime());
        if (!outage && clock().getTime() >= shortRetryUntil) await stopRetrying(operation, message);
        continue;
      }

      await repository.completeOperation(operation.id);
      try {
        await onComplete?.(operation);
      } catch (error) {
        console.error('Operation completion callback failed', error);
      }
    }
  }

  async function stopRetrying(operation: PendingOperation, message: string, pause = false): Promise<void> {
    const now = clock().toISOString();
    const state = pause ? 'paused' : 'failed';
    if (pause) message = '自动重试已暂停，本机修改已保留。请重试或忽略此记录。';
    await repository.failOperation(operation.id, message, now, state);
    try {
      await onFailed?.({ ...operation, state }, message);
    } catch (error) {
      console.error('Operation failure callback failed', error);
    }
  }

  return {
    async enqueue(input: QueueInput, applyLocal?: () => Promise<void>): Promise<number> {
      const id = await repository.enqueueOperation({
        ...input,
        retryUntil: new Date(clock().getTime() + OUTAGE_WINDOW_MS).toISOString()
      });
      try {
        await applyLocal?.();
      } catch (error) {
        await repository.completeOperation(id);
        throw error;
      }
      kick();
      return id;
    },

    start(): void {
      kick();
    },

    notifyOnline(): void {
      if (!deferred.size) return;
      deferred.clear();
      kick();
    },

    async retry(id: number): Promise<void> {
      const now = clock();
      await repository.retryOperation(id, new Date(now.getTime() + OUTAGE_WINDOW_MS).toISOString(), now.toISOString());
      kick();
    },

    async waitForIdle(): Promise<void> {
      while (running) await running;
    }
  };
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
