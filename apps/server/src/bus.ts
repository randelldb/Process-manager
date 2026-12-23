import { EventEmitter } from 'node:events';
import type { RunPush } from '@pm/engine';

/** In-process pub/sub for live run updates (feeds the SSE endpoint). */
export class RunBus {
  private emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0);
  }

  publish(push: RunPush) {
    this.emitter.emit(push.runId, push);
    this.emitter.emit('*', push);
  }

  subscribe(runId: string | '*', listener: (push: RunPush) => void): () => void {
    this.emitter.on(runId, listener);
    return () => this.emitter.off(runId, listener);
  }
}
