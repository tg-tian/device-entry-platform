import mongoose, { Schema, Document } from 'mongoose';
import type { BaseDeviceModel } from '@tgapk/lowcode-common/device-model';

interface IDevice extends Document {
  tenantId: string;
  sceneId: string;
  deviceId: string;
  provider: string;
  category: string;
  deviceName?: string;
  isAccessible: boolean;
  metaModel?: BaseDeviceModel;
  pointX?: number | null;
  pointY?: number | null;
  state: {
    reported: Record<string, any>;
    desired: Record<string, any>;
  };
  metadata: {
    lastUpdated: number;
    isOnline: boolean;
    version: number;
  };
}

/**
 * 定义设备实体在 MongoDB 中的存储结构。
 */
const DeviceSchema = new Schema<IDevice>({
  tenantId: { type: String, required: true },
  sceneId: { type: String, required: true },
  deviceId: { type: String, required: true },
  provider: { type: String, required: true },
  category: { type: String, required: true },
  deviceName: { type: String },
  isAccessible: { type: Boolean, default: false },
  metaModel: { type: Schema.Types.Mixed },
  pointX: { type: Number, default: null },
  pointY: { type: Number, default: null },
  state: {
    reported: { type: Schema.Types.Mixed, default: {} },
    desired: { type: Schema.Types.Mixed, default: {} }
  },
  metadata: {
    lastUpdated: { type: Number, default: Date.now },
    isOnline: { type: Boolean, default: false },
    version: { type: Number, default: 1 }
  }
}, { timestamps: true });

// 旧 devices 集合保留给迁移脚本。物理影子仍由设备编号唯一标识。
DeviceSchema.index({ tenantId: 1, sceneId: 1, deviceId: 1 }, { unique: true });
export const DeviceModel = mongoose.model<IDevice>('SceneDevice', DeviceSchema, 'scene_devices');
