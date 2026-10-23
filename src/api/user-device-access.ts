import axios from 'axios';
import { SystemConfigDAO } from '../dao/system-config-dao';

export function requireUserId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 128) {
    throw new Error('Missing or invalid userId');
  }
  return value.trim();
}

export async function loadVisibleModelIds(userId: string): Promise<Set<string>> {
  const baseUrl = await new SystemConfigDAO().getMapperLoaderUrl() || process.env.MAPPER_LOADER_URL;
  if (!baseUrl) throw new Error('设备库地址未配置');
  const { data } = await axios.get(`${baseUrl.replace(/\/$/, '')}/meta/device-models`, {
    params: { userId: requireUserId(userId) },
    timeout: 5000
  });
  if (!Array.isArray(data)) throw new Error('设备模型列表格式错误');
  return new Set(data.map((model) => model.modelId).filter((id): id is string => typeof id === 'string' && !!id));
}

export function isDeviceVisible(device: any, modelIds: Set<string>): boolean {
  return typeof device?.metaModel?.modelId === 'string' && modelIds.has(device.metaModel.modelId);
}
