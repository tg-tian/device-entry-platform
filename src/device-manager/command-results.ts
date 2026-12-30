import { randomUUID } from 'node:crypto';
import type { DeviceCommand } from '@tgapk/lowcode-common/device-command';

export type CommandFailure = { status: number; code: number; message: string };
export class CommandError extends Error {
  constructor(public status: number, public code: number, message: string) { super(message); }
}
export type ResponsePolicy = { mode: 'sync' | 'task'; timeoutMs: number; waitMs: number };
export type CommandTask = {
  taskId: string;
  tenantId: string;
  sceneId: string;
  modelId: string;
  deviceId: string;
  action: string;
  status: 'pending' | 'succeeded' | 'failed';
  createdAt: Date;
  deadlineAt: Date;
  expiresAt: Date;
  result?: unknown;
  error?: CommandFailure;
};
export interface CommandTaskStore {
  create(task: CommandTask): Promise<void>;
  finish(task: CommandTask): Promise<CommandTask>;
  get(taskId: string, tenantId: string): Promise<CommandTask | null>;
}

const timeoutFailure: CommandFailure = { status: 504, code: 50401, message: 'Device command timed out' };
const maxResultBytes = 8 * 1024 * 1024;

// Policies live in the model's existing extensible metadata, so all action names are treated alike.
export function responsePolicy(device: any, action: string): ResponsePolicy | undefined {
  const actions = device?.metaModel?.actions;
  if (!actions || !Object.prototype.hasOwnProperty.call(actions, action)) {
    throw new CommandError(400, 40001, 'Unknown device action');
  }
  const policies = device.metaModel.extensions?.extraMeta?.commandResponses;
  if (!policies || !Object.prototype.hasOwnProperty.call(policies, action)) return;
  const policy = policies[action];
  const mode = policy?.mode;
  const timeoutMs = policy?.timeoutMs ?? 55000;
  const waitMs = mode === 'sync' ? timeoutMs : policy?.waitMs ?? 1000;
  if (!['sync', 'task'].includes(mode) || !Number.isInteger(timeoutMs) || timeoutMs < 1 ||
      timeoutMs > 55000 || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > timeoutMs) {
    throw new CommandError(500, 50002, 'Invalid command response policy');
  }
  return { mode, timeoutMs, waitMs };
}

type Pending = {
  task: CommandTask;
  durable: boolean;
  chunks: Map<number, string>;
  parts?: number;
  bytes: number;
  finishing: boolean;
  done: Promise<CommandTask>;
  resolve: (task: CommandTask) => void;
  timer: NodeJS.Timeout;
};

export class CommandResults {
  private pending = new Map<string, Pending>();

  constructor(private store: CommandTaskStore) {}

  async execute(tenantId: string, sceneId: string, modelId: string, command: DeviceCommand, policy: ResponsePolicy,
    send: (command: DeviceCommand) => Promise<void>, signal?: AbortSignal): Promise<CommandTask> {
    if (this.pending.size >= 64 ||
        [...this.pending.values()].filter(p => p.task.tenantId === tenantId).length >= 8) {
      throw new CommandError(429, 42901, 'Too many pending device commands');
    }
    const now = Date.now();
    const task: CommandTask = {
      taskId: "command:" + randomUUID(), tenantId, sceneId, modelId, deviceId: command.deviceId, action: command.action,
      status: 'pending', createdAt: new Date(now), deadlineAt: new Date(now + policy.timeoutMs),
      expiresAt: new Date(now + 10 * 60000),
    };
    let resolve!: Pending['resolve'];
    const done = new Promise<CommandTask>(finish => { resolve = finish; });
    const pending: Pending = {
      task, durable: policy.mode === 'task', chunks: new Map(), bytes: 0,
      finishing: false, done, resolve,
      timer: setTimeout(() => { void this.finish(pending, undefined, timeoutFailure); }, policy.timeoutMs),
    };
    // Register before any I/O. An adapter may deliver a reply inside send().
    this.pending.set(task.taskId, pending);
    try {
      if (pending.durable) await this.store.create(task);
    } catch {
      clearTimeout(pending.timer);
      this.pending.delete(task.taskId);
      throw new CommandError(503, 50302, 'Unable to store command task');
    }
    const cancel = () => {
      if (!pending.durable) void this.finish(pending, undefined,
        { status: 499, code: 49901, message: 'HTTP client disconnected' });
    };
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    let waitTimer: NodeJS.Timeout | undefined;
    try {
      if (!pending.finishing && !signal?.aborted) {
        void Promise.resolve().then(() => send({
          ...command, params: { ...command.params, requestId: task.taskId },
        })).catch(error => {
          const status = error instanceof CommandError ? error.status : 400;
          void this.finish(pending, undefined, {
            status, code: error instanceof CommandError ? error.code : 40001,
            message: error instanceof Error ? error.message : 'Command dispatch failed',
          });
        });
      } else if (pending.durable && signal?.aborted) {
        await this.finish(pending, undefined, {status: 499, code: 49901, message: 'Request cancelled before dispatch'});
      }
      if (policy.mode === 'sync') return await done;
      return await Promise.race([
        done,
        new Promise<CommandTask>(resolveWait => {
          waitTimer = setTimeout(() => resolveWait({ ...task }), policy.waitMs);
        }),
      ]);
    } finally {
      clearTimeout(waitTimer);
      signal?.removeEventListener('abort', cancel);
    }
  }

  // The Mapper supplies this generic envelope. Business result contents remain opaque.
  accept(event: any): void {
    const reply = event?.payload?.actionResult;
    if (!reply || typeof reply.requestId !== 'string') return;
    const pending = this.pending.get(reply.requestId);
    if (!pending || pending.finishing || event.deviceId !== pending.task.deviceId ||
        event.deviceModel !== pending.task.modelId || reply.action !== pending.task.action) return;
    const invalid = () => {
      void this.finish(pending, undefined, { status: 502, code: 50201, message: 'Invalid device response' });
    };
    if (reply.ok === false) {
      const code = Number.isInteger(reply.code) ? reply.code : 50001;
      const inferredStatus = Math.floor(code / 100);
      const status = inferredStatus >= 400 && inferredStatus <= 599 ? inferredStatus : 502;
      void this.finish(pending, undefined, {
        status, code, message: typeof reply.message === 'string' ? reply.message.slice(0, 2000) : 'Device command failed',
      });
      return;
    }
    if (reply.ok !== true || !Number.isInteger(reply.parts) || reply.parts < 1 || reply.parts > 2048 ||
        !Number.isInteger(reply.part) || reply.part < 0 || reply.part >= reply.parts ||
        typeof reply.json !== 'string' || (pending.parts !== undefined && pending.parts !== reply.parts)) {
      invalid(); return;
    }
    pending.parts = reply.parts;
    if (pending.chunks.has(reply.part)) {
      if (pending.chunks.get(reply.part) !== reply.json) invalid();
      return;
    }
    pending.bytes += Buffer.byteLength(reply.json);
    if (pending.bytes > maxResultBytes) { invalid(); return; }
    pending.chunks.set(reply.part, reply.json);
    if (pending.chunks.size === pending.parts) {
      try {
        const json = Array.from({ length: pending.parts }, (_,i) => pending.chunks.get(i)).join('');
        void this.finish(pending, JSON.parse(json));
      } catch { invalid(); }
    }
  }

  private async finish(pending: Pending, result?: unknown, error?: CommandFailure): Promise<void> {
    if (pending.finishing) return;
    pending.finishing = true;
    clearTimeout(pending.timer);
    pending.chunks.clear();
    if (Date.now() >= pending.task.deadlineAt.getTime()) error = timeoutFailure;
    let finished: CommandTask = { ...pending.task, status: error ? 'failed' : 'succeeded' };
    if (error) finished.error = error;
    else finished.result = result;
    try {
      if (pending.durable) finished = await this.store.finish(finished);
    } catch {
      finished.status = 'failed';
      delete finished.result;
      finished.error = { status: 503, code: 50302, message: 'Unable to store command result' };
    } finally {
      this.pending.delete(pending.task.taskId);
      pending.resolve(finished);
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.pending.values()].map(p => this.finish(p, undefined,
      { status: 503, code: 50303, message: 'Command service stopped' })));
  }
}
