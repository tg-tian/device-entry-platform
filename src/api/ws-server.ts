import http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import type { WsMessage } from '@tgapk/lowcode-common/ws-message';
import { DeviceManager } from '../device-manager/device-manager';
import { isDeviceVisible, loadVisibleModelIds, requireUserId } from './user-device-access';

/**
 * 将设备事件广播能力挂载到现有 HTTP 服务上。
 * @param dm 设备运行时管理器。
 * @param server 已启动的 HTTP Server。
 * @returns 已绑定用户过滤的 WebSocket 服务。
 */
export function startWsServer(dm: DeviceManager, server: http.Server): WebSocketServer {
  const wss = new WebSocketServer({ server, path: '/ws' });
  const scopes = new Map<WebSocket, Set<string>>();

  async function broadcast(topic: WsMessage['topic'], payload: any) {
    try {
      if (typeof payload?.deviceId !== 'string') return;
      const device = await dm.getDevice(payload.deviceId);
      if (!device) return;
      const payloadModelId = payload.metaModel?.modelId ?? payload.deviceModel;
      const message: WsMessage = { topic, data: payload };
      for (const [ws, modelIds] of scopes) {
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

    let userId: string;
    try {
      const params = new URL(req.url || '/', 'http://localhost').searchParams;
      if (params.getAll('userId').length !== 1) throw new Error('Invalid userId');
      userId = requireUserId(params.get('userId'));
    } catch {
      ws.close(1008, 'Missing or invalid userId');
      return;
    }

    async function refreshScope() {
      scopes.delete(ws);
      try {
        const modelIds = await loadVisibleModelIds(userId);
        if (ws.readyState === WebSocket.OPEN) scopes.set(ws, modelIds);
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
    dm.removeListener('device.discovery', discoveryHandler);
    dm.removeListener('device.updated', updatedHandler);
    dm.removeListener('device.event', eventHandler);
    scopes.clear();
  });
  console.log('[WS] User-scoped device stream attached on /ws');
  return wss;
}
