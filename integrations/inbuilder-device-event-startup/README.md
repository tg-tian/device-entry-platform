# iGIX 设备服务集成

该插件运行在 iGIX 的 BCC 服务中，独立于 Node.js 设备接入服务构建。它通过当前 CAF 会话获取租户，为设备列表、指令和事件地址追加 `tenantId`，并保留列表地址末尾的 `modelId=` 参数。前端调用 iGIX 的设备列表接口时不需要传入账号。

## 构建

在本目录执行以下命令。使用与目标 iGIX 兼容的 JDK，将 `IGIX_CLASSPATH` 设置为目标环境的 CAF、UBML、Spring 和 AOP Alliance 依赖路径。仅打包本插件的类和资源。

```bash
set -eu
: "${IGIX_CLASSPATH:?请设置 iGIX 依赖路径}"
classes=$(mktemp -d)
javac -encoding UTF-8 -cp "$IGIX_CLASSPATH" -d "$classes" DeviceEventStartup.java
jar cf device-event-startup.jar -C "$classes" . META-INF/spring.factories device-event-startup.properties
```

## 部署与核对

- 按实际部署调整 `device-event-startup.properties`。示例使用本机设备服务的 3000 端口。
- 备份旧插件后将 JAR 放入 iGIX 的 `server/platform/runtime/bcc/libs/`，确保没有重复版本。重启对应环境后，通过不同租户的会话核对设备列表。
- 常驻事件监听使用配置中的后台账号和租户，默认为 `admin` 和 `10000`。一个监听实例只订阅该后台租户。交互式设备列表和指令使用各自的会话租户。
