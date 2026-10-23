import { test } from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';
import { SystemConfigDAO } from '../src/dao/system-config-dao';
import { isDeviceVisible, loadVisibleModelIds, requireUserId } from '../src/api/user-device-access';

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
