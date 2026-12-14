import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import http from 'http';
import { DeviceDAO } from '../dao/device-dao';
import { ShadowDAO } from '../dao/shadow-dao';
import { ProviderDAO } from '../dao/provider-dao';
import { SystemConfigDAO } from '../dao/system-config-dao';
import { DeviceManager } from '../device-manager/device-manager';
import { CommandTaskDAO } from '../dao/command-task-dao';
import { CommandError, CommandResults, CommandTask, responsePolicy } from '../device-manager/command-results';
import { discoveredDeviceForUser, isDeviceVisible, loadVisibleModelIds, requireUserId } from './user-device-access';

/**
 * 启动对外提供设备、影子和供应商接口的 HTTP 服务。
 * @param port HTTP 服务监听端口。
 * @param dm 设备运行时管理器。
 * @returns 已创建并开始监听的 HTTP Server。
 */
export function startHttpServer(port: number, dm: DeviceManager): http.Server {
  const app = express();
  app.use(express.json());
  const deviceDAO = new DeviceDAO();
  const shadowDAO = new ShadowDAO();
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
    const devices = await deviceDAO.getAllDevices();
    res.set('Cache-Control', 'no-store').json(devices.map(d => ({
      id: d.deviceId, name: d.deviceName || d.deviceId, modelId: d.metaModel?.modelId || ''
    })));
  });

  app.use(async (req, res, next) => {
    if (!/^\/(devices|deviceShadows|discoverDevices)(\/|$)/.test(req.path)) return next();
    let userId: string;
    try {
      userId = requireUserId(req.query.userId);
    } catch {
      return res.status(400).json({ message: 'Missing or invalid userId' });
    }
    try {
      res.locals.userId = userId;
      res.locals.visibleModelIds = await loadVisibleModelIds(userId);
      next();
    } catch {
      res.status(503).json({ message: '无法获取当前用户可见的设备模型' });
    }
  });

  async function visibleDevices<T extends { deviceId: string }>(devices: T[], modelIds: Set<string>): Promise<T[]> {
    const runtime = new Map((await dm.getAllDevices()).map((device) => [device.deviceId, device]));
    return devices.filter((device) => isDeviceVisible(device, modelIds)
      && isDeviceVisible(runtime.get(device.deviceId) || device, modelIds));
  }

  async function findDevice(id: string) {
    return await dm.getDevice(id) || await deviceDAO.getDevice(id);
  }

  function devicePatch(data: Record<string, any> = {}) {
    return Object.fromEntries(['deviceName', 'pointX', 'pointY', 'state', 'metadata']
      .filter((key) => Object.prototype.hasOwnProperty.call(data, key))
      .map((key) => [key, data[key]]));
  }

  app.get('/deviceShadows', async (_req, res) => {
    const shadows = await shadowDAO.getAllShadows();
    res.json(await visibleDevices(shadows, res.locals.visibleModelIds));
  });

  app.get('/devices', async (req, res) => {
    const id = req.query.id;
    if (id !== undefined && (typeof id !== 'string' || !id)) return res.status(400).json({ message: 'Invalid device id' });
    if (id) {
      const d = await deviceDAO.getDevice(id);
      if (!isDeviceVisible(d, res.locals.visibleModelIds) || !isDeviceVisible(await findDevice(id), res.locals.visibleModelIds)) return res.status(404).json({ message: 'not found' });
      return res.json(d);
    }

    const devices = await deviceDAO.getAllDevices();
    res.json(await visibleDevices(devices, res.locals.visibleModelIds));
  });

  app.get('/devices/by-model', async (req, res) => {
    const modelId = req.query.modelId;
    if (typeof modelId !== 'string' || !modelId) {
      return res.status(400).json({ message: 'Missing modelId query parameter' });
    }
    const devices = await deviceDAO.getDevicesByModelId(modelId);
    res.json(await visibleDevices(devices, res.locals.visibleModelIds));
  });

  app.get('/devices/:id', async (req, res) => {
    const d = await deviceDAO.getDevice(req.params.id);
    if (!isDeviceVisible(d, res.locals.visibleModelIds) || !isDeviceVisible(await findDevice(req.params.id), res.locals.visibleModelIds)) return res.status(404).json({ message: 'not found' });
    res.json(d);
  });

  app.post('/devices', async (req, res) => {
    try {
      const id = req.body?.deviceId;
      if (typeof id !== 'string' || !id) return res.status(400).json({ message: 'Missing deviceId' });
      const device = await findDevice(id);
      if (!device || !isDeviceVisible(device, res.locals.visibleModelIds)) return res.status(404).json({ message: 'not found' });
      await deviceDAO.saveDevice({ ...device, ...devicePatch(req.body) });
      res.status(201).json({ ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, error: String(e) });
    }
  });

  app.put('/devices/:id', async (req, res) => {
    try {
      const device = await findDevice(req.params.id);
      if (!device || !isDeviceVisible(device, res.locals.visibleModelIds)) return res.status(404).json({ message: 'not found' });
      await deviceDAO.updateDevice(req.params.id, devicePatch(req.body));
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ ok: false, error: String(e) });
    }
  });

  app.delete('/devices/:id', async (req, res) => {
    try {
      if (!isDeviceVisible(await findDevice(req.params.id), res.locals.visibleModelIds)) return res.status(404).json({ message: 'not found' });
      await deviceDAO.deleteDevice(req.params.id);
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
    res.json(list.map((device) => discoveredDeviceForUser(device, res.locals.visibleModelIds)));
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
    const statusUrl = '/devices/command/tasks/' + task.taskId + '?userId=' + encodeURIComponent(task.userId);
    res.setHeader('Location', statusUrl);
    res.setHeader('Retry-After', '1');
    return res.status(202).json({
      taskId: task.taskId, status: 'pending', statusUrl,
      deadlineAt: task.deadlineAt, expiresAt: task.expiresAt,
    });
  }

  app.get('/devices/command/tasks/:taskId', async (req, res) => {
    const task = await taskDAO.get(String(req.params.taskId), res.locals.userId);
    if (!task || !res.locals.visibleModelIds.has(task.modelId)) {
      return res.status(404).json({ code: 40401, message: 'Task not found or expired' });
    }
    const device = await dm.getDevice(task.deviceId);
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
      if (!device || !isDeviceVisible(device, res.locals.visibleModelIds)) {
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
        res.locals.userId, device.metaModel!.modelId, { deviceId: id, action, params }, policy,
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
