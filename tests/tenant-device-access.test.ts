import { test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { discoveredDeviceForTenant, isDeviceVisible, loadVisibleModelIds, requireTenantId } from '../src/api/tenant-device-access';

test('rejects missing, repeated and blank tenant identifiers', () => {
  for (const value of [undefined, '', ' ', ['10000', '20000'], 'admin', '10000,20000', '00', '0', ' 1', '9223372036854775808']) {
    assert.throws(() => requireTenantId(value));
  }
  assert.equal(requireTenantId('10000'), '10000');
});

test('only devices with a visible model are included', () => {
  const firstTenant = new Set(['industrial']);
  const secondTenant = new Set(['agricultural']);
  const device = { metaModel: { modelId: 'industrial' } };
  assert.equal(isDeviceVisible(device, firstTenant), true);
  assert.equal(isDeviceVisible(device, secondTenant), false);
  assert.equal(isDeviceVisible({ deviceId: 'unknown' }, firstTenant), false);
});

test('explicit device selections intersect the model scope and do not reveal state through discovery', async () => {
  const originalGet = axios.get;
  const config = { ...process.env };
  try {
    process.env.PERMISSIONS_SCOPE_URL = 'http://backend/internal/device-scope';
    process.env.PERMISSIONS_SERVICE_KEY = 'test-key';
    const data = { sceneId: 28, models: ['pump'], inherit: false, devices: ['p1', 'c1'] };
    axios.get = (async () => ({ data })) as unknown as typeof axios.get;
    const scope = await loadVisibleModelIds('10000');
    const pump = { deviceId: 'p1', metaModel: { modelId: 'pump' }, state: { private: true } };
    const other = { ...pump, deviceId: 'p2' };
    assert.ok(isDeviceVisible(pump, scope));
    assert.ok(!isDeviceVisible(other, scope));
    assert.ok(!isDeviceVisible({ deviceId: 'c1', metaModel: { modelId: 'camera' } }, scope));
    assert.equal(discoveredDeviceForTenant(other, scope).state, undefined);
    data.devices = [];
    assert.ok(!isDeviceVisible(pump, await loadVisibleModelIds('10000')));
    data.inherit = true;
    assert.ok(isDeviceVisible(other, await loadVisibleModelIds('10000')));
  } finally {
    axios.get = originalGet;
    for (const name of ['PERMISSIONS_SCOPE_URL', 'PERMISSIONS_SERVICE_KEY']) {
      if (config[name] === undefined) delete process.env[name];
      else process.env[name] = config[name];
    }
  }
});

test('loads only the authoritative tenant scope, including the active scene', async (t) => {
  process.env.PERMISSIONS_SCOPE_URL = 'http://backend/internal/device-scope';
  process.env.PERMISSIONS_SERVICE_KEY = 'test-key';
  let sceneId: unknown = 28;
  t.mock.method(axios, 'get', async (url: string, config: any) => {
    assert.equal(url, 'http://backend/internal/device-scope');
    assert.deepEqual(config.params, { tenantId: '20000' });
    assert.equal(config.headers['X-Device-Service'], 'test-key');
    assert.equal(config.maxRedirects, 0);
    return { data: { sceneId, models: ['agricultural'], devices: [], inherit: true } };
  });
  const scope = await loadVisibleModelIds('20000');
  assert.equal(scope.sceneId, '28');
  assert.ok(scope.has('agricultural'));
  for (sceneId of [undefined, null, -1, 1.5, 'not a scene']) {
    await assert.rejects(loadVisibleModelIds('20000'));
  }
  delete process.env.PERMISSIONS_SERVICE_KEY;
  await assert.rejects(loadVisibleModelIds('20000'), /配置不完整/);
});
