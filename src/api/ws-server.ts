import http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import type { WsMessage } from '@tgapk/lowcode-common/ws-message';
import { DeviceDAO } from '../dao/device-dao';
import { DeviceManager } from '../device-manager/device-manager';
import { isDeviceVisible, loadVisibleModelIds, requireTenantId, type SceneScope } from './tenant-device-access';

/**
 * 将设备事件广播能力挂载到现有 HTTP 服务上。
 * @param dm 设备运行时管理器。
 * @param server 已启动的 HTTP Server。
 * @returns 已绑定租户过滤的 WebSocket 服务。
 */
export function startWsServer(dm: DeviceManager, server: http.Server): WebSocketServer {
  const wss = new WebSocketServer({ server, path: '/ws' });
  const scopes = new Map<WebSocket, { tenantId: string; modelIds: SceneScope; bound: Set<string> }>();

  function bindingChanged(tenantId: string, sceneId: string, deviceId: string, added: boolean) {
    for (const scope of scopes.values()) {
      if (scope.tenantId !== tenantId || scope.modelIds.sceneId !== sceneId) continue;
      if (added) scope.bound.add(deviceId);
      else scope.bound.delete(deviceId);
    }
  }

  async function loadScope(tenantId: string) {
    const modelIds = await loadVisibleModelIds(tenantId);
    const bound = await new DeviceDAO(tenantId, modelIds.sceneId).deviceIds();
    return { tenantId, modelIds, bound };
  }

  // A model can be assigned just before its Mapper is created. Do not lose that discovery
  // while waiting for the periodic scope refresh.
  async function refreshDiscoveryScopes() {
    const pending = new Map<string, ReturnType<typeof loadScope>>();
    await Promise.all([...scopes].map(async ([ws, scope]) => {
      if (!pending.has(scope.tenantId)) pending.set(scope.tenantId, loadScope(scope.tenantId));
      try {
        const updated = await pending.get(scope.tenantId)!;
        if (ws.readyState === WebSocket.OPEN && scopes.get(ws) === scope) scopes.set(ws, updated);
      } catch {
        scopes.delete(ws);
        ws.close(1011, 'Unable to load visible device models');
      }
    }));
  }

  async function broadcast(topic: WsMessage['topic'], payload: any) {
    try {
      if (typeof payload?.deviceId !== 'string') return;
      const device = await dm.getDevice(payload.deviceId);
      if (!device) return;
      const payloadModelId = payload.metaModel?.modelId ?? payload.deviceModel;
      const message: WsMessage = { topic, data: payload };
      if (topic === 'device.discovery' && device.metaModel) await refreshDiscoveryScopes();
      for (const [ws, { modelIds, bound }] of scopes) {
        if (topic !== 'device.discovery' && !bound.has(payload.deviceId)) continue;
        if (ws.readyState === WebSocket.OPEN && isDeviceVisible(device, modelIds)
          && (payloadModelId === undefined || modelIds.has(payloadModelId))) {
          ws.send(JSON.stringify(message), (error) => {
            if (error) ws.close(1011, 'Device stream failed');
          });
        }
      }
    } catch (error) {
      console.error('[WS] Device event failed', error);
    }
  }

  const discoveryHandler = (payload: any) => { void broadcast('device.discovery', payload); };
  const updatedHandler = (payload: any) => { void broadcast('device.updated', payload); };
  const eventHandler = (payload: any) => { void broadcast('device.event', payload); };
  dm.on('scene.binding', bindingChanged);
  dm.on('device.discovery', discoveryHandler);
  dm.on('device.updated', updatedHandler);
  dm.on('device.event', eventHandler);

  wss.on('connection', (ws, req) => {
    let refreshTimer: NodeJS.Timeout | undefined;
    ws.on('error', () => { scopes.delete(ws); });
    ws.on('close', () => {
      scopes.delete(ws);
      if (refreshTimer) clearInterval(refreshTimer);
      void dm.flushNow().catch((error) => console.error('[WS] Flush failed', error));
    });

    let tenantId: string;
    try {
      const params = new URL(req.url || '/', 'http://localhost').searchParams;
      if (params.getAll('tenantId').length !== 1) throw new Error('Invalid tenantId');
      tenantId = requireTenantId(params.get('tenantId'));
    } catch {
      ws.close(1008, 'Missing or invalid tenantId');
      return;
    }

    async function refreshScope() {
      scopes.delete(ws);
      try {
        const scope = await loadScope(tenantId);
        if (ws.readyState === WebSocket.OPEN) scopes.set(ws, scope);
      } catch {
        ws.close(1011, 'Unable to load visible device models');
      }
    }

    void refreshScope().then(() => {
      if (ws.readyState === WebSocket.OPEN) {
        // shortcut: 关联变更最多延迟 30 秒生效，需要即时生效时接入关联变更通知。
        refreshTimer = setInterval(() => { void refreshScope(); }, 30000);
      }
    });
  });

  wss.on('close', () => {
    dm.removeListener('scene.binding', bindingChanged);
    dm.removeListener('device.discovery', discoveryHandler);
    dm.removeListener('device.updated', updatedHandler);
    dm.removeListener('device.event', eventHandler);
    scopes.clear();
  });
  console.log('[WS] Tenant-scoped device stream attached on /ws');
  return wss;
}
