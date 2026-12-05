import type {
  EngineCapabilities,
  ExecutionHandlers,
  ExecutionRequest,
  ExecutionSession,
  PreparedScript,
  ScriptingEngine,
} from '@luxalgo/vela';
import { PineWorkerEngine } from '@luxalgo/vela-pinets';

interface WorkerSlot {
  engine: PineWorkerEngine;
  computing: boolean;
}

/**
 * Runs each indicator instance on its own dedicated PineWorkerEngine thread.
 * If a new execution starts while the previous symbol/timeframe is still computing
 * synchronously in the worker, the stale worker is terminated immediately so rapid
 * symbol/timeframe switching never builds up a calculation backlog.
 */
export class ParallelPineEngine implements ScriptingEngine {
  readonly language = 'pine';
  readonly capabilities: EngineCapabilities = {
    streaming: true,
    visibleRange: true,
    inputs: true,
    props: true,
  };

  private slots = new Map<string, WorkerSlot>();
  private preparedCache = new Map<string, { source: string; prepared: PreparedScript }>();

  private getSlot(instanceId: string, resetIfBusy = false): WorkerSlot {
    let slot = this.slots.get(instanceId);
    if (slot && resetIfBusy && slot.computing) {
      slot.engine.terminate();
      slot = undefined;
      this.slots.delete(instanceId);
    }
    if (!slot) {
      slot = { engine: new PineWorkerEngine(), computing: false };
      this.slots.set(instanceId, slot);
    }
    return slot;
  }

  async prepare(source: string, instanceId: string): Promise<PreparedScript> {
    const cached = this.preparedCache.get(instanceId);
    if (cached && cached.source === source) {
      return cached.prepared;
    }
    const prepared = await this.getSlot(instanceId).engine.prepare(source, instanceId);
    this.preparedCache.set(instanceId, { source, prepared });
    return prepared;
  }

  execute(req: ExecutionRequest, handlers: ExecutionHandlers): ExecutionSession {
    const token = req.prepared.token as { instanceId?: string } | undefined;
    const instanceId = token?.instanceId ?? 'default';

    // Terminate any mid-compute worker from an abandoned symbol/timeframe immediately.
    const slot = this.getSlot(instanceId, true);
    slot.computing = req.historyState !== 'backfill';
    let sessionStopped = false;

    const wrappedHandlers: ExecutionHandlers = {
      onModel: (model) => {
        if (sessionStopped) return;
        slot.computing = false;
        handlers.onModel(model);
      },
      onAlert: handlers.onAlert,
      onWarning: handlers.onWarning,
      onError: (err) => {
        if (sessionStopped) return;
        slot.computing = false;
        handlers.onError?.(err);
      },
      onDone: () => {
        if (sessionStopped) return;
        slot.computing = false;
        handlers.onDone?.();
      },
    };

    const inner = slot.engine.execute(req, wrappedHandlers);
    return {
      getContext: inner.getContext ? (s) => inner.getContext!(s) : undefined,
      stop: () => {
        sessionStopped = true;
        // If stopped while still computing synchronously, kill the worker so it doesn't block the next run.
        if (slot.computing) {
          slot.engine.terminate();
          this.slots.delete(instanceId);
          slot.computing = false;
          return;
        }
        inner.stop();
      },
      update: (inputs, props) => {
        slot.computing = true;
        inner.update(inputs, props);
      },
      setVisibleRange: (range) => inner.setVisibleRange(range),
      notifyBars: (reason) => {
        if (reason === 'complete') slot.computing = true;
        inner.notifyBars(reason);
      },
    };
  }

  disposeIndicator(instanceId: string): void {
    this.preparedCache.delete(instanceId);
    const slot = this.slots.get(instanceId);
    if (slot) {
      slot.engine.terminate();
      this.slots.delete(instanceId);
    }
  }

  terminateAll(): void {
    this.preparedCache.clear();
    for (const slot of this.slots.values()) {
      slot.engine.terminate();
    }
    this.slots.clear();
  }
}
