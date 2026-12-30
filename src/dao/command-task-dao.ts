import mongoose, { Schema } from 'mongoose';
import type { CommandTask, CommandTaskStore } from '../device-manager/command-results';

const schema = new Schema<CommandTask>({
  taskId: { type: String, required: true, unique: true },
  tenantId: { type: String, required: true },
  sceneId: { type: String, required: true },
  modelId: { type: String, required: true },
  deviceId: { type: String, required: true },
  action: { type: String, required: true },
  status: { type: String, enum: ['pending', 'succeeded', 'failed'], required: true },
  createdAt: { type: Date, required: true },
  deadlineAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true, expires: 0 },
  result: Schema.Types.Mixed,
  error: Schema.Types.Mixed,
}, { minimize: false });
export const CommandTaskModel = mongoose.model<CommandTask>('CommandTask', schema);

export class CommandTaskDAO implements CommandTaskStore {
  async create(task: CommandTask): Promise<void> {
    await CommandTaskModel.create(task);
  }
  async finish(task: CommandTask): Promise<CommandTask> {
    const stored = await CommandTaskModel.findOneAndUpdate(
      { taskId: task.taskId, tenantId: task.tenantId, status: 'pending' },
      { $set: { status: task.status, result: task.result, error: task.error } },
      { new: true },
    ).lean().maxTimeMS(3000);
    const current = stored ?? await CommandTaskModel.findOne({
      taskId: task.taskId, tenantId: task.tenantId,
    }).lean().maxTimeMS(3000);
    if (!current) throw new Error('Command task missing');
    return current as CommandTask;
  }
  async get(taskId: string, tenantId: string): Promise<CommandTask | null> {
    const filter = { taskId, tenantId, expiresAt: { $gt: new Date() } };
    // Also expires orphaned work after a process restart. Polling never replays the command.
    await CommandTaskModel.updateOne(
      { ...filter, status: 'pending', deadlineAt: { $lte: new Date() } },
      { $set: { status: 'failed', error: { status: 504, code: 50401, message: 'Device command timed out' } } },
    ).maxTimeMS(3000);
    return await CommandTaskModel.findOne(filter).lean().maxTimeMS(3000) as CommandTask | null;
  }
}
