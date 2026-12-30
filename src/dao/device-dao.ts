import type { Device } from '@tgapk/lowcode-common/device';
import { DeviceModel } from './schemas/device-schema';

/**
 * 提供设备实体的持久化读写能力。
 */
export class DeviceDAO {
  private readonly scope: { tenantId: string; sceneId: string };

  constructor(tenantId: string, sceneId: string) {
    if (!tenantId || !sceneId) throw new Error('设备绑定缺少租户或生效场景');
    this.scope = { tenantId, sceneId };
  }

  async deviceIds(): Promise<Set<string>> {
    return new Set(await DeviceModel.distinct('deviceId', this.scope));
  }

  /**
   * 查询单个设备。
   * @param deviceId 设备标识。
   * @returns 匹配的设备数据，未找到时返回 undefined。
   */
  async getDevice(deviceId: string): Promise<Device | undefined> {
    const device = await DeviceModel.findOne({ ...this.scope, deviceId }).lean();
    return device ? (device as unknown as Device) : undefined;
  }

  /**
   * 保存设备数据，不存在时自动创建。
   * @param device 待保存的设备对象。
   * @returns 保存完成后的 Promise。
   */
  async saveDevice(device: Device & { pointX?: number | null; pointY?: number | null }): Promise<void> {
    const { deviceId, provider, category, deviceName, isAccessible, metaModel, pointX, pointY, state, metadata } = device;
    await DeviceModel.findOneAndUpdate(
      { ...this.scope, deviceId },
      { $set: { provider, category, deviceName, isAccessible, metaModel, pointX, pointY, state, metadata } },
      { upsert: true, new: true }
    );
  }

  /**
   * 按补丁更新设备数据。
   * @param deviceId 设备标识。
   * @param patch 待更新的设备字段。
   * @returns 更新完成后的 Promise。
   */
  async updateDevice(deviceId: string, patch: Partial<Device>): Promise<void> {
    await DeviceModel.findOneAndUpdate(
      { ...this.scope, deviceId },
      { $set: patch },
      { new: true }
    );
  }

  /**
   * 删除指定设备。
   * @param deviceId 设备标识。
   * @returns 删除完成后的 Promise。
   */
  async deleteDevice(deviceId: string): Promise<void> {
    await DeviceModel.deleteOne({ ...this.scope, deviceId });
  }

  /**
   * 查询全部设备。
   * @returns 设备列表。
   */
  async getAllDevices(): Promise<Device[]> {
    const devices = await DeviceModel.find(this.scope).lean();
    return devices as unknown as Device[];
  }

  /**
   * 按模型标识查询设备。
   * @param modelId 设备模型标识。
   * @returns 设备列表。
   */
  async getDevicesByModelId(modelId: string): Promise<Device[]> {
    const devices = await DeviceModel.find({ ...this.scope, 'metaModel.modelId': modelId }).lean();
    return devices as unknown as Device[];
  }
}
