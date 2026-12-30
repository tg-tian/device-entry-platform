import axios from 'axios';

export function requireTenantId(value: unknown): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,18}$/.test(value)
    || (value.length === 19 && value > '9223372036854775807')) {
    throw new Error('Missing or invalid tenantId');
  }
  return value;
}

export class NoActiveScene extends Error {}

// An omitted allowlist inherits the model scope. An empty set grants no devices.
export type DeviceScope = Set<string> & { deviceIds?: Set<string> };

export type SceneScope = DeviceScope & { sceneId: string };

export async function loadVisibleModelIds(tenantId: string): Promise<SceneScope> {
  const serviceKey = process.env.PERMISSIONS_SERVICE_KEY;
  const scopeUrl = process.env.PERMISSIONS_SCOPE_URL;
  if (!serviceKey || !scopeUrl) throw new Error('设备权限服务配置不完整');
  // Only the trusted scope service can decide the active scene and device allowlist.
  const { data } = await axios.get(scopeUrl, {
    params: { tenantId: requireTenantId(tenantId) }, timeout: 5000, maxRedirects: 0, proxy: false,
    headers: { 'X-Device-Service': serviceKey }
  });
  const ids = (values: unknown): values is string[] =>
    Array.isArray(values) && values.every(v => typeof v === 'string' && v.length > 0);
  if (!ids(data?.models) || !ids(data.devices) || typeof data.inherit !== 'boolean')
    throw new Error('设备权限数据格式错误');
  if (data.sceneId === null) throw new NoActiveScene('当前租户暂无生效场景');
  if (!Number.isSafeInteger(data.sceneId) || data.sceneId <= 0) throw new Error('生效场景数据格式错误');
  const scope = Object.assign(new Set<string>(data.models), { sceneId: String(data.sceneId) }) as SceneScope;
  if (!data.inherit) scope.deviceIds = new Set(data.devices);
  return scope;
}

export function isDeviceVisible(device: any, modelIds: DeviceScope): boolean {
  return typeof device?.metaModel?.modelId === 'string' && modelIds.has(device.metaModel.modelId)
    && (!modelIds.deviceIds || modelIds.deviceIds.has(device.deviceId));
}

export function discoveredDeviceForTenant(device: any, modelIds: DeviceScope) {
  if (modelIds.deviceIds && !modelIds.deviceIds.has(device.deviceId)) {
    const { deviceId, deviceName, provider, category } = device;
    return { deviceId, deviceName, provider, category, isAccessible: false, inaccessibleReason: 'device_not_granted',
      inaccessibleMessage: '当前租户未获此设备的使用权限' };
  }
  if (isDeviceVisible(device, modelIds)) return device;
  const { deviceId, deviceName, provider, category } = device;
  if (device.isAccessible === false && !device.metaModel) {
    const { deviceModel, inaccessibleReason, inaccessibleMessage } = device;
    return { deviceId, deviceName, provider, category, deviceModel, isAccessible: false, inaccessibleReason, inaccessibleMessage };
  }
  return { deviceId, deviceName, provider, category, isAccessible: false, inaccessibleReason: 'missing_tenant_model' };
}
