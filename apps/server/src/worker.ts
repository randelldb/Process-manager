import type { RunEngine } from '@pm/engine';
import { logger } from './logger.ts';

/**
 * Background worker inside the server process. Picks up queued runs (new runs, and runs whose
 * human request was answered) and advances them, a few at a time.
 */
export class Worker {
  private running = new Set<string>();
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly engine: RunEngine,
    private readonly queuedIds: () => string[],
    private readonly concurrency = 3,
    private readonly pollMs = 2000,
  ) {}

  start() {
    const recovered = this.engine.recoverAfterRestart();
    if (recovered) logger.warn({ recovered }, 'Marked interrupted runs as failed');
    this.timer = setInterval(() => this.kick(), this.pollMs);
    this.kick();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /** Look for work now. */
  kick() {
    if (this.stopped) return;
    for (const id of this.queuedIds()) {
      if (this.running.size >= this.concurrency) return;
      if (this.running.has(id)) continue;
      this.running.add(id);
      this.engine
        .advance(id)
        .catch((err) => logger.error({ err, runId: id }, 'Worker error'))
        .finally(() => {
          this.running.delete(id);
          this.kick();
        });
    }
  }

  /** Resolves when no run is being processed (used by tests). */
  async idle(): Promise<void> {
    while (this.running.size > 0 || this.queuedIds().length > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
  }
}
