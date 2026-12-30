import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import http from 'http';
import { DeviceDAO } from '../dao/device-dao';
import type { DeviceShadow } from '../device-manager/shadow/shadow-manager';
import { ProviderDAO } from '../dao/provider-dao';
import { SystemConfigDAO } from '../dao/system-config-dao';
import { DeviceManager } from '../device-manager/device-manager';
import { CommandTaskDAO } from '../dao/command-task-dao';
import { CommandError, CommandResults, CommandTask, responsePolicy } from '../device-manager/command-results';
import { discoveredDeviceForTenant, isDeviceVisible, loadVisibleModelIds, NoActiveScene, requireTenantId } from './tenant-device-access';

/**
 * 启动对外提供设备、影子和供应商接口的 HTTP 服务。
 * @param port HTTP 服务监听端口。
 * @param dm 设备运行时管理器。
 * @returns 已创建并开始监听的 HTTP Server。
 */
export function startHttpServer(port: number, dm: DeviceManager): http.Server {
  const app = express();
  app.use(express.json());
  function bindings(res: express.Response): DeviceDAO {
    return res.locals.deviceDAO;
  }
  const providerDAO = new ProviderDAO();
  const systemConfigDAO = new SystemConfigDAO();
  const taskDAO = new CommandTaskDAO();
  const commandResults = new CommandResults(taskDAO);
  const onCommandResult = (event: unknown) => commandResults.accept(event);
  dm.on('command.result', onCommandResult);

  app.get('/internal/permission-devices', async (req, res) => {
    const expected = Buffer.from(process.env.PERMISSIONS_SERVICE_KEY || '');
    const supplied = Buffer.from(req.get('X-Device-Service') || '');
    if (!expected.length || expected.length !== supplied.length || !timingSafeEqual(expected, supplied))
      return res.sendStatus(403);
    const devices = await dm.getAllDevices();
    res.set('Cache-Control', 'no-store').json(devices.map(d => ({
      id: d.deviceId, name: d.deviceName || d.deviceId, modelId: d.metaModel?.modelId || ''
    })));
  });

  app.use(async (req, res, next) => {
    if (!/^\/(devices|deviceShadows|discoverDevices)(\/|$)/.test(req.path)) return next();
    let tenantId: string;
    try {
      tenantId = requireTenantId(req.query.tenantId);
    } catch {
      return res.status(400).json({ message: 'Missing or invalid tenantId' });
    }
    try {
      res.locals.tenantId = tenantId;
      const scope = await loadVisibleModelIds(tenantId);
      res.locals.visibleModelIds = scope;
      res.locals.deviceDAO = new DeviceDAO(tenantId, scope.sceneId);
      res.set('Cache-Control', 'no-store');
      next();
    } catch (error) {
      if (error instanceof NoActiveScene) return res.status(409).json({ message: error.message });
      res.status(503).json({ message: '无法获取当前租户可见的设备模型' });
    }
  });

  /** 展示最新运行状态，同时保留已接入设备的名称和场景点位。 */
  function withShadow<T extends { deviceId: string; state: DeviceShadow['state'] }>(device: T, shadow?: DeviceShadow): T {
    if (!shadow) return device;
    const { state, metadata, metaModel, isAccessible, deviceModel } = shadow;
    const location = device.state?.reported?.location;
    const reported = location === undefined ? state.reported : { ...state.reported, location };
    return { ...device, state: { ...state, reported }, metadata, metaModel, isAccessible, deviceModel };
  }

  async function visibleDevices<T extends { deviceId: string; state: DeviceShadow['state'] }>(devices: T[], modelIds: Set<string>): Promise<T[]> {
    const runtime = new Map((await dm.getAllDevices()).map((device) => [device.deviceId, device]));
    return devices.filter((device) => isDeviceVisible(device, modelIds)
      && isDeviceVisible(runtime.get(device.deviceId) || device, modelIds))
      .map(device => withShadow(device, runtime.get(device.deviceId)));
  }

  async function visibleDevice(id: string, res: express.Response) {
    const modelIds = res.locals.visibleModelIds;
    const saved = await bindings(res).getDevice(id);
    const live = await dm.getDevice(id);
    if (saved && isDeviceVisible(saved, modelIds) && isDeviceVisible(live || saved, modelIds)) {
      return withShadow(saved, live);
    }
  }

  async function findDevice(id: string, res: express.Response) {
    return await dm.getDevice(id) || await bindings(res).getDevice(id);
  }

  function devicePatch(data: Record<string, any> = {}) {
    return Object.fromEntries(['deviceName', 'pointX', 'pointY', 'state', 'metadata']
      .filter((key) => Object.prototype.hasOwnProperty.call(data, key))
      .map((key) => [key, data[key]]));
  }

  app.get('/deviceShadows', async (_req, res) => {
    const shadows = await dm.getAllDevices();
    const ids = await bindings(res).deviceIds();
    res.json(shadows.filter(device => ids.has(device.deviceId) && isDeviceVisible(device, res.locals.visibleModelIds)));
  });

  app.get('/devices', async (req, res) => {
    const id = req.query.id;
    if (id !== undefined && (typeof id !== 'string' || !id)) return res.status(400).json({ message: 'Invalid device id' });
    if (id) {
      const d = await visibleDevice(id, res);
      if (!d) return res.status(404).json({ message: 'not found' });
      return res.json(d);
    }

    const devices = await bindings(res).getAllDevices();
    res.json(await visibleDevices(devices, res.locals.visibleModelIds));
  });

  app.get('/devices/by-model', async (req, res) => {
    const modelId = req.query.modelId;
    if (typeof modelId !== 'string' || !modelId) {
      return res.status(400).json({ message: 'Missing modelId query parameter' });
    }
    const devices = await bindings(res).getDevicesByModelId(modelId);
    res.json(await visibleDevices(devices, res.locals.visibleModelIds));
  });

  app.get('/devices/:id', async (req, res) => {
    const d = await visibleDevice(req.params.id, res);
    if (!d) return res.status(404).json({ message: 'not found' });
    res.json(d);
  });

  app.post('/devices', async (req, res) => {
    try {
      const id = req.body?.deviceId;
      if (typeof id !== 'string' || !id) return res.status(400).json({ message: 'Missing deviceId' });
      const device = await findDevice(id, res);
      if (!device || device.isAccessible === false || !isDeviceVisible(device, res.locals.visibleModelIds)) return res.status(403).json({ message: '当前设备缺少可用的设备模型或 Mapper，无法接入' });
      await bindings(res).saveDevice({ ...device, ...devicePatch(req.body) });
      dm.emit('scene.binding', res.locals.tenantId, res.locals.visibleModelIds.sceneId, id, true);
      res.status(201).json({ ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, error: String(e) });
    }
  });

  app.put('/devices/:id', async (req, res) => {
    try {
      if (!await visibleDevice(req.params.id, res)) return res.status(404).json({ message: 'not found' });
      await bindings(res).updateDevice(req.params.id, devicePatch(req.body));
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, error: String(e) });
    }
  });

  app.delete('/devices/:id', async (req, res) => {
    try {
      if (!await visibleDevice(req.params.id, res)) return res.status(404).json({ message: 'not found' });
      await bindings(res).deleteDevice(req.params.id);
      dm.emit('scene.binding', res.locals.tenantId, res.locals.visibleModelIds.sceneId, req.params.id, false);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, error: String(e) });
    }
  });

  app.get('/providers', async (_req, res) => {
    const list = await providerDAO.getAllProviders();
    res.json(list);
  });

  app.get('/providers/:provider', async (req, res) => {
    const cfg = await providerDAO.getProviderConfig(req.params.provider);
    if (!cfg) return res.status(404).json({ message: 'not found' });
    res.json(cfg);
  });

  app.post('/providers', async (req, res) => {
    try {
      await providerDAO.registerProvider(req.body);
      res.status(201).json({ ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, error: String(e) });
    }
  });

  app.put('/providers/:provider', async (req, res) => {
    try {
      await providerDAO.updateProvider(req.params.provider, req.body);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, error: String(e) });
    }
  });

  app.delete('/providers/:provider', async (req, res) => {
    try {
      await providerDAO.deleteProvider(req.params.provider);
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, error: String(e) });
    }
  });

  app.get('/discoverDevices', async (_req, res) => {
    const list = await dm.getAllDevices();
    res.json(list.map((device) => discoveredDeviceForTenant(device, res.locals.visibleModelIds)));
  });

  app.get('/system/mapper-loader-url', async (_req, res) => {
    try {
      const url = await systemConfigDAO.getMapperLoaderUrl() || process.env.MAPPER_LOADER_URL || '';
      res.json({ url });
    } catch (e) {
      res.status(400).json({ ok: false, error: String(e) });
    }
  });

  app.put('/system/mapper-loader-url', async (req, res) => {
    try {
      const url = String(req.body?.url || '').trim();
      if (!url) {
        return res.status(400).json({ ok: false, error: 'Missing url' });
      }
      await systemConfigDAO.setMapperLoaderUrl(url);
      await dm.refreshMapperLibrary();
      res.json({ ok: true, url });
    } catch (e) {
      res.status(400).json({ ok: false, error: String(e) });
    }
  });

  function taskResponse(res: express.Response, task: CommandTask) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Task-Id', task.taskId);
    res.setHeader('X-Task-Status', task.status);
    if (task.status === 'succeeded') return res.status(200).json(task.result);
    if (task.status === 'failed') {
      const error = task.error!;
      return res.status(error.status).json({
        taskId: task.taskId, status: 'failed', code: error.code, message: error.message,
      });
    }
    const statusUrl = '/devices/command/tasks/' + task.taskId + '?tenantId=' + encodeURIComponent(task.tenantId);
    res.setHeader('Location', statusUrl);
    res.setHeader('Retry-After', '1');
    return res.status(202).json({
      taskId: task.taskId, status: 'pending', statusUrl,
      deadlineAt: task.deadlineAt, expiresAt: task.expiresAt,
    });
  }

  app.get('/devices/command/tasks/:taskId', async (req, res) => {
    const task = await taskDAO.get(String(req.params.taskId), res.locals.tenantId);
    if (!task || task.sceneId !== res.locals.visibleModelIds.sceneId || !res.locals.visibleModelIds.has(task.modelId)) {
      return res.status(404).json({ code: 40401, message: 'Task not found or expired' });
    }
    const device = await visibleDevice(task.deviceId, res);
    if (!device || device.metaModel?.modelId !== task.modelId || !isDeviceVisible(device, res.locals.visibleModelIds)) {
      return res.status(404).json({ code: 40401, message: 'Task not found or expired' });
    }
    return taskResponse(res, task);
  });

  app.post('/devices/command', async (req, res) => {
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.once('close', onClose);
    try {
      const id = req.body?.deviceId;
      const action = req.body?.action;
      const params = req.body?.params ?? {};
      if (typeof id !== 'string' || !id || typeof action !== 'string' || !action ||
          !params || typeof params !== 'object' || Array.isArray(params)) {
        throw new CommandError(400, 40001, 'Invalid deviceId, action or params');
      }
      const device = await dm.getDevice(id);
      if (!device || !await visibleDevice(id, res)) {
        throw new CommandError(404, 40401, 'Device not found');
      }
      const policy = responsePolicy(device, action);
      if (!policy) {
        await dm.sendDeviceCommand(req.body);
        return res.json({ ok: true });
      }
      if (device.isAccessible === false) throw new CommandError(403, 40301, 'Device is not accessible');
      if (device.metadata?.isOnline === false && Date.now() - device.metadata.lastUpdated > 15000) {
        throw new CommandError(503, 50301, 'Device is offline');
      }
      const task = await commandResults.execute(
        res.locals.tenantId, res.locals.visibleModelIds.sceneId, device.metaModel!.modelId, { deviceId: id, action, params }, policy,
        command => dm.sendDeviceCommand(command), abort.signal,
      );
      if (!res.destroyed) return taskResponse(res, task);
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof CommandError) return res.status(error.status).json({ code: error.code, message: error.message });
      res.status(400).json({ ok: false, error: String(error), code: 40001, message: String(error) });
    } finally {
      res.removeListener('close', onClose);
    }
  });

  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[HTTP] Request failed', error);
    const status = (error as { status?: number })?.status;
    res.status(status && status >= 400 && status < 600 ? status : 500).json({ message: '设备请求处理失败' });
  });

  const server = http.createServer(app);
  server.once('close', () => {
    dm.removeListener('command.result', onCommandResult);
    void commandResults.close();
  });
  server.listen(port, () => {
    console.log(`[HTTP] Server listening on port ${port}`);
  });
  return server;
}
