import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { isDeviceVisible, loadVisibleModelIds, requireTenantId } from '../api/tenant-device-access';
import { DeviceModel } from '../dao/schemas/device-schema';
import { connectDB } from '../infrastructure/database';

dotenv.config();

/** 只复制指定租户当前场景允许的旧绑定，不修改 devices 或覆盖新绑定。 */
async function migrate() {
  const [tenant, expectedScene, flag, ...extra] = process.argv.slice(2);
  if (!tenant || !expectedScene || (flag && flag !== '--apply') || extra.length) {
    throw new Error('用法 npm run migrate:devices -- <tenantId> <sceneId> [--apply]');
  }
  const tenantId = requireTenantId(tenant);
  const scope = await loadVisibleModelIds(tenantId);
  if (scope.sceneId !== expectedScene) throw new Error('指定场景与当前租户的生效场景不一致');
  if (!process.env.MONGO_URI) throw new Error('请明确配置 MONGO_URI');
  await connectDB();
  const legacy = mongoose.connection.collection('devices');
  let matched = 0;
  let inserted = 0;
  if (flag === '--apply') await DeviceModel.init();
  for await (const row of legacy.find()) {
    if (!row.deviceId || !isDeviceVisible(row, scope)) continue;
    const { deviceId, provider, category, deviceName, isAccessible, metaModel, pointX, pointY, state, metadata } = row;
    const key = { tenantId, sceneId: scope.sceneId, deviceId };
    matched++;
    if (flag === '--apply') {
      const result = await DeviceModel.updateOne(key, {
        $setOnInsert: { ...key, provider, category, deviceName, isAccessible, metaModel, pointX, pointY, state, metadata }
      }, { upsert: true, timestamps: false, runValidators: true });
      inserted += result.upsertedCount;
    }
  }
  console.log({ tenantId, sceneId: scope.sceneId, matched, inserted, dryRun: flag !== '--apply' });
}

migrate().catch(error => {
  console.error('迁移失败', error.message);
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());
