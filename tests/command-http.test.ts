import { DeviceDAO } from '../src/dao/device-dao';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import axios from 'axios';
import { startHttpServer } from '../src/api/http-server';
import { SystemConfigDAO } from '../src/dao/system-config-dao';
import { CommandTaskDAO } from '../src/dao/command-task-dao';
import { CommandTask } from '../src/device-manager/command-results';
import { DeviceManager } from '../src/device-manager/device-manager';

test('HTTP keeps a generic endpoint, handles 200/202, and scopes polling to owner and current model access', async (t) => {
  const original = {
    get: axios.get, url: SystemConfigDAO.prototype.getMapperLoaderUrl,
    create: CommandTaskDAO.prototype.create, finish: CommandTaskDAO.prototype.finish, task: CommandTaskDAO.prototype.get,
  };
  const rows = new Map<string, CommandTask>();
  const dm: any = new EventEmitter();
  let allowFirst = true;
  const device = {
    deviceId:'scanner-42', state:{reported:{}}, isAccessible:true, metadata:{isOnline:true},
    metaModel: {modelId:'scanner', actions:{capture:{},analyse:{},quick:{},legacy:{},bad:{}},
      extensions:{extraMeta:{commandResponses:{
        capture:{mode:'sync',timeoutMs:500},
        analyse:{mode:'task',waitMs:0,timeoutMs:500},
        quick:{mode:'task',waitMs:100,timeoutMs:500},
        bad:{mode:'sync',timeoutMs:500},
      }}}},
  };
  dm.getDevice = async (id: string) => id === device.deviceId ? device : undefined;
  dm.sendDeviceCommand = async (command: any) => {
    if(command.action==='legacy') return;
    const reply = {requestId:command.params.requestId, action:command.action, ok:true, part:0, parts:1, json:'{"value":42}'};
    const payload = command.action==='bad'
      ? {actionResult:{...reply,ok:false,code:40002,message:'invalid range'}}
      : {actionResult:reply};
    const send = () => { void DeviceManager.prototype.reportEvent.call(dm,device.deviceId,payload,'scanner'); };
    if(command.action==='analyse') setTimeout(send,30); else send();
  };
  let broadcast = 0;
  dm.on('device.event',()=>{broadcast++;});
  SystemConfigDAO.prototype.getMapperLoaderUrl = async ()=>'http://metadata';
  process.env.PERMISSIONS_SCOPE_URL = 'http://metadata/internal/device-scope';
  process.env.PERMISSIONS_SERVICE_KEY = 'test-key';
  let activeScene = 28;
  t.mock.method(DeviceDAO.prototype, 'getDevice', async () => device);
  axios.get = (async (_url: string, options: any) => ({data: {
    sceneId: activeScene, inherit: true, devices: [],
    models: options.params.tenantId==='10000' && !allowFirst ? [] : ['scanner']
  }})) as any;
  CommandTaskDAO.prototype.create = async task => {rows.set(task.taskId,structuredClone(task));};
  CommandTaskDAO.prototype.finish = async task => {rows.set(task.taskId,structuredClone(task));return task;};
  CommandTaskDAO.prototype.get = async (id,user) => rows.get(id)?.tenantId===user ? rows.get(id)! : null;
  const server = startHttpServer(0,dm);
  try {
    await once(server,'listening');
    const base='http://127.0.0.1:'+(server.address() as any).port;
    async function post(action: string) {
      return fetch(base+'/devices/command?tenantId=10000',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({deviceId:device.deviceId,action,params:{}})});
    }
    for(const action of ['capture','quick']) {
      const response=await post(action);
      assert.equal(response.status,200); assert.deepEqual(await response.json(),{value:42});
    }
    const ack=await post('legacy');assert.deepEqual(await ack.json(),{ok:true});
    const pending=await post('analyse');assert.equal(pending.status,202);
    const task:any=await pending.json();assert.equal(task.status,'pending');
    assert.equal(pending.headers.get('location'),task.statusUrl);
    const other=await fetch(base+task.statusUrl.replace('10000','20000'));assert.equal(other.status,404);
    await new Promise(r=>setTimeout(r,45));
    activeScene = 29;
    assert.equal((await fetch(base+task.statusUrl)).status, 404);
    activeScene = 28;
    const result=await fetch(base+task.statusUrl);assert.equal(result.status,200);
    assert.equal(result.headers.get('x-task-status'),'succeeded');
    assert.deepEqual(await result.json(),{value:42});
    allowFirst=false;
    assert.equal((await fetch(base+task.statusUrl)).status,404);
    allowFirst=true;
    assert.equal((await post('bad')).status,400);
    assert.equal((await post('unknown')).status,400);
    assert.equal(broadcast,0,'private command results must not reach model-wide WebSocket subscribers');
    await DeviceManager.prototype.reportEvent.call(dm,device.deviceId,{alarm:{state:'active'}},'scanner');
    assert.equal(broadcast,1,'alarms still reach the normal event stream');
  } finally {
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    axios.get=original.get; SystemConfigDAO.prototype.getMapperLoaderUrl=original.url;
    CommandTaskDAO.prototype.create=original.create;CommandTaskDAO.prototype.finish=original.finish;
    CommandTaskDAO.prototype.get=original.task;
  }
});
