import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { CommandResults, CommandTask, CommandTaskStore, responsePolicy } from '../src/device-manager/command-results';

class MemoryStore implements CommandTaskStore {
  rows = new Map<string, CommandTask>();
  async create(task: CommandTask) { this.rows.set(task.taskId, structuredClone(task)); }
  async finish(task: CommandTask) { this.rows.set(task.taskId, structuredClone(task)); return task; }
  async get(id: string, tenant: string) {
    const task = this.rows.get(id);
    return task?.tenantId === tenant ? task : null;
  }
}
const sync = { mode: 'sync' as const, timeoutMs: 500, waitMs: 500 };
const command = { deviceId: 'sensor-a', action: 'scan', params: { requestId: 'caller-supplied' } };
function emit(results: CommandResults, sent: any, json: string, part = 0, parts = 1, extra = {}) {
  results.accept({ deviceId: sent.deviceId, deviceModel: 'generic-sensor',
    payload: { actionResult: { requestId: sent.params.requestId, action: sent.action, ok: true, json, part, parts, ...extra } } });
}

test('model policies use arbitrary operation names and preserve legacy acknowledgements', () => {
  const device = {metaModel: {actions: {inspect: {}, start: {}}, extensions: {extraMeta: {
    commandResponses: {inspect: {mode:'task', waitMs: 0}},
  }}}};
  assert.equal(responsePolicy(device, 'start'), undefined);
  assert.deepEqual(responsePolicy(device, 'inspect'), {mode:'task',waitMs:0,timeoutMs:55000});
  assert.throws(() => responsePolicy(device, 'toString'));
  (device.metaModel.extensions.extraMeta.commandResponses.inspect as any).timeoutMs = 60000;
  assert.throws(() => responsePolicy(device, 'inspect'));
});

test('immediate replies are registered before dispatch and use server-generated correlation', async () => {
  const store = new MemoryStore(), results = new CommandResults(store);
  const result = await results.execute('10000', '28', 'generic-sensor', command, sync, async sent => {
    assert.notEqual(sent.params!.requestId, command.params.requestId);
    emit(results, sent, '{"value":7}');
  });
  assert.deepEqual(result.result, {value:7});
  assert.equal(result.status, 'succeeded');
  assert.equal(store.rows.size, 0);
});

test('concurrent requests accept out-of-order duplicate fragments without cross-delivery', async () => {
  const results = new CommandResults(new MemoryStore());
  await Promise.all([1, 2].map(value => results.execute('10000', '28','generic-sensor',command,sync, async sent => {
    results.accept({deviceId:'other',deviceModel:'generic-sensor',payload:{actionResult:{
      requestId:sent.params!.requestId,action:sent.action,ok:true,parts:1,part:0,json:'"wrong"',
    }}});
    emit(results,sent,String(value)+'}',1,2);
    emit(results,sent,String(value)+'}',1,2);
    await delay(2);
    emit(results,sent,'{"value":',0,2);
  }).then(task => assert.deepEqual(task.result,{value}))));
});

test('task returns pending and persists the eventual complete result for its owner', async () => {
  const store = new MemoryStore(), results = new CommandResults(store);
  let sent: any;
  const task = await results.execute('10000', '28','generic-sensor',command,
    {mode:'task',timeoutMs:500,waitMs:0},async c => { sent=c; });
  assert.equal(task.status,'pending');
  assert.equal(await store.get(task.taskId,'20000'),null);
  emit(results,sent,'{"rows":[1,2]}');
  await delay(2);
  assert.deepEqual((await store.get(task.taskId,'10000'))?.result,{rows:[1,2]});
});

test('timeout ends incomplete responses; late replies cannot overwrite failure', async () => {
  const store = new MemoryStore(), results = new CommandResults(store);
  let sent: any;
  const task = await results.execute('10000', '28','generic-sensor',command,
    {mode:'task',timeoutMs:20,waitMs:0},async c => {sent=c; emit(results,c,'{',0,2);});
  await delay(35);
  assert.equal((await store.get(task.taskId,'10000'))?.error?.status,504);
  emit(results,sent,'}',1,2);
  assert.equal((await store.get(task.taskId,'10000'))?.status,'failed');
});

test('invalid fragments and device failures return errors without parsing business data', async () => {
  for (const extra of [{parts:0},{parts:2049},{part:-1},{json:'invalid'},{ok:false,code:40002,message:'window too large'}]) {
    const results = new CommandResults(new MemoryStore());
    const task = await results.execute('10000', '28','generic-sensor',command,sync,
      async sent=>emit(results,sent,'{}',0,1,extra));
    assert.equal(task.status,'failed');
    assert.equal(task.error?.status,'ok' in extra ? 400 : 502);
  }
  const results = new CommandResults(new MemoryStore());
  const task = await results.execute('10000', '28','generic-sensor',command,sync,async sent=>{
    emit(results,sent,'a',0,2);emit(results,sent,'b',0,2);
  });
  assert.equal(task.error?.status,502);
});

test('disconnect cleans up synchronous waiting; task work continues after HTTP 202', async () => {
  const store = new MemoryStore(), results = new CommandResults(store), abort = new AbortController();
  const task = await results.execute('10000', '28','generic-sensor',command,sync,
    async () => { abort.abort(); },abort.signal);
  assert.equal(task.error?.status,499);
  let sent:any;
  const later = await results.execute('10000', '28','generic-sensor',command,{mode:'task',timeoutMs:500,waitMs:0},
    async c => {sent=c;});
  emit(results,sent,'{}');
  await delay(2);
  assert.equal((await store.get(later.taskId,'10000'))?.status,'succeeded');
});

test('dispatch failures and shutdown terminate waiting commands', async () => {
  const store = new MemoryStore(), results = new CommandResults(store);
  const failed = await results.execute('10000', '28','generic-sensor',command,sync,async()=>{throw Error('bad arguments');});
  assert.equal(failed.error?.message,'bad arguments');
  const task = await results.execute('10000', '28','generic-sensor',command,{mode:'task',timeoutMs:500,waitMs:0},async()=>{});
  await results.close();
  assert.equal((await store.get(task.taskId,'10000'))?.error?.code,50303);
});
