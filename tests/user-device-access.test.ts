import { test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { SystemConfigDAO } from '../src/dao/system-config-dao';
import { discoveredDeviceForUser, isDeviceVisible, loadVisibleModelIds, requireUserId } from '../src/api/user-device-access';

test('rejects missing, repeated and blank user identities', () => {
  for (const value of [undefined, '', ' ', ['user1', 'user2'], 'x'.repeat(129)]) {
    assert.throws(() => requireUserId(value));
  }
  assert.equal(requireUserId('user1'), 'user1');
});

test('only devices with a visible model are included', () => {
  const user1 = new Set(['industrial']);
  const user2 = new Set(['agricultural']);
  const device = { metaModel: { modelId: 'industrial' } };
  assert.equal(isDeviceVisible(device, user1), true);
  assert.equal(isDeviceVisible(device, user2), false);
  assert.equal(isDeviceVisible({ deviceId: 'unknown' }, user1), false);
});

test('explicit device selections intersect the model scope and do not reveal state through discovery', async () => {
  const originalGet = axios.get;
  const config = { ...process.env };
  try {
    process.env.PERMISSIONS_SCOPE_URL = 'http://backend/internal/device-scope';
    process.env.PERMISSIONS_SERVICE_KEY = 'test-key';
    const data = { models: ['pump'], inherit: false, devices: ['p1', 'c1'] };
    axios.get = (async () => ({ data })) as unknown as typeof axios.get;
    const scope = await loadVisibleModelIds('user');
    const pump = { deviceId: 'p1', metaModel: { modelId: 'pump' }, state: { private: true } };
    const other = { ...pump, deviceId: 'p2' };
    assert.ok(isDeviceVisible(pump, scope));
    assert.ok(!isDeviceVisible(other, scope));
    assert.ok(!isDeviceVisible({ deviceId: 'c1', metaModel: { modelId: 'camera' } }, scope));
    assert.equal(discoveredDeviceForUser(other, scope).state, undefined);
    data.devices = [];
    assert.ok(!isDeviceVisible(pump, await loadVisibleModelIds('user')));
    data.inherit = true;
    assert.ok(isDeviceVisible(other, await loadVisibleModelIds('user')));
  } finally {
    axios.get = originalGet;
    for (const name of ['PERMISSIONS_SCOPE_URL', 'PERMISSIONS_SERVICE_KEY']) {
      if (config[name] === undefined) delete process.env[name];
      else process.env[name] = config[name];
    }
  }
});

test('queries the configured backend with userId and fails on invalid responses', async () => {
  const originalGet = axios.get;
  const originalUrl = SystemConfigDAO.prototype.getMapperLoaderUrl;
  try {
    SystemConfigDAO.prototype.getMapperLoaderUrl = async () => 'http://backend/';
    axios.get = (async (url: string, config: any) => {
      assert.equal(url, 'http://backend/meta/device-models');
      assert.equal(config.params.userId, 'user2');
      return { data: [{ modelId: 'agricultural' }] };
    }) as typeof axios.get;
    assert.deepEqual(await loadVisibleModelIds('user2'), new Set(['agricultural']));
    axios.get = (async () => ({ data: { error: 'unavailable' } })) as typeof axios.get;
    await assert.rejects(loadVisibleModelIds('user2'));
  } finally {
    axios.get = originalGet;
    SystemConfigDAO.prototype.getMapperLoaderUrl = originalUrl;
  }
});
