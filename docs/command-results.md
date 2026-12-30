# 通用命令结果与任务轮询

操作入口为 `POST /devices/command?tenantId=...`，请求体包含 `deviceId`、`action` 和可选 `params`。平台根据设备的物模型选择回包方式。物模型来自元工具后端，接入平台按既有 Mapper 加载机制读取。

在 `model.extensions.extraMeta.commandResponses` 中配置需要结果的操作。例如任意设备的 inspect 操作可以声明：

```json
{
  "inspect": {"mode":"sync","timeoutMs":10000},
  "analyse": {"mode":"task","timeoutMs":55000,"waitMs":1000}
}
```

未配置的操作继续返回原有下发确认 `{"ok":true}`。sync 等待完整结果后返回 200；task 在 waitMs 内完成返回 200，否则返回 202 和 taskId、statusUrl、deadlineAt、expiresAt。操作名由模型声明，平台不解释其业务含义。timeoutMs 最大 55000，waitMs 范围为 0 到 timeoutMs。

平台向操作参数注入唯一 requestId，格式为 `command:<UUID>`。Mapper 负责将参数下发给设备，并把回执映射成以下统一事件：

```json
{
  "actionResult": {
    "requestId":"command:请求编号",
    "action":"inspect",
    "ok":true,
    "part":0,
    "parts":1,
    "json":"{\"value\":42}"
  }
}
```

part 从 0 开始。json 是结果 JSON 的字符串片段。平台支持乱序和完全相同的重复分片，校验设备编号、模型、操作名和请求编号。单结果最多 2048 片、8 MiB。Mapper 可以转换其他设备的回执格式，最终结果内容由设备定义。

失败回执使用 `{requestId,action,ok:false,code,message}`。五位错误码的前三位为 HTTP 状态，例如 40002、42901、50401。未知格式返回 502。受管命令回执通过内部 command.result 事件处理，报警继续使用 device.event；受管命令结果不会广播给同模型的其他 WebSocket 用户。

轮询地址为 `GET /devices/command/tasks/:taskId?tenantId=...`。pending 返回 202，成功返回 200 和原始结果，失败返回对应 4xx/5xx 和 taskId、status、code、message。响应头含 X-Task-Id、X-Task-Status；202 同时提供 Location 和 Retry-After。任务仅允许提交时所在租户和场景中仍有模型与设备访问权限的成员读取。

任务使用现有 MongoDB 的 commandtasks 集合保存，expiresAt TTL 索引负责清理。保留期限为受理后 10 分钟，查询也会显式拒绝过期任务。完成结果可跨重启读取；重启中断的 pending 任务在原截止时间后返回 504。轮询不会重放命令。同步等待仅占用进程内存，客户端断开会释放等待；已经受理的持久化任务继续执行。

每个进程最多同时等待 64 条命令，每个租户最多 8 条，超限返回 429。设备操作自身的并发限制也可以通过失败回执返回 429。数据库不可用时任务请求失败，平台不会在任务登记失败后下发操作。

验证通用处理和 HTTP 路由：

```sh
npm run build
node --require ts-node/register --test tests/command-results.test.ts tests/command-http.test.ts
```
