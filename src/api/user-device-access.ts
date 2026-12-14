import axios from 'axios';
import { SystemConfigDAO } from '../dao/system-config-dao';

export function requireUserId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 128) {
    throw new Error('Missing or invalid userId');
  }
  return value.trim();
}

// An omitted allowlist inherits the model scope. An empty set grants no devices.
export type DeviceScope = Set<string> & { deviceIds?: Set<string> };

export async function loadVisibleModelIds(userId: string): Promise<DeviceScope> {
  const serviceKey = process.env.PERMISSIONS_SERVICE_KEY;
  const scopeUrl = process.env.PERMISSIONS_SCOPE_URL;
  if (serviceKey || scopeUrl) {
    if (!serviceKey || !scopeUrl) throw new Error('设备权限服务配置不完整');
    // Never send the service key to the user-editable Mapper URL.
    const { data } = await axios.get(scopeUrl, {
      params: { userId: requireUserId(userId) }, timeout: 5000, maxRedirects: 0,
      headers: { 'X-Device-Service': serviceKey }
    });
    const ids = (values: unknown): values is string[] =>
      Array.isArray(values) && values.every(v => typeof v === 'string' && v.length > 0);
    if (!ids(data?.models) || !ids(data.devices) || typeof data.inherit !== 'boolean')
      throw new Error('设备权限数据格式错误');
    const scope: DeviceScope = new Set(data.models);
    if (!data.inherit) scope.deviceIds = new Set(data.devices);
    return scope;
  }
  const baseUrl = await new SystemConfigDAO().getMapperLoaderUrl() || process.env.MAPPER_LOADER_URL;
  if (!baseUrl) throw new Error('设备库地址未配置');
  const { data } = await axios.get(`${baseUrl.replace(/\/$/, '')}/meta/device-models`, {
    params: { userId: requireUserId(userId) },
    timeout: 5000
  });
  if (!Array.isArray(data)) throw new Error('设备模型列表格式错误');
  return new Set(data.map((model) => model.modelId).filter((id): id is string => typeof id === 'string' && !!id));
}

export function isDeviceVisible(device: any, modelIds: DeviceScope): boolean {
  return typeof device?.metaModel?.modelId === 'string' && modelIds.has(device.metaModel.modelId)
    && (!modelIds.deviceIds || modelIds.deviceIds.has(device.deviceId));
}

export function discoveredDeviceForUser(device: any, modelIds: DeviceScope) {
  if (modelIds.deviceIds && !modelIds.deviceIds.has(device.deviceId)) {
    const { deviceId, deviceName, provider, category } = device;
    return { deviceId, deviceName, provider, category, isAccessible: false, inaccessibleReason: 'device_not_granted',
      inaccessibleMessage: '当前用户未获此设备的使用权限' };
  }
  if (device.isAccessible === false || isDeviceVisible(device, modelIds)) return device;
  return { ...device, isAccessible: false, inaccessibleReason: 'missing_user_model' };
}
