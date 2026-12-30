# 房间感知与设备扩展

同一个私有插件可以复用一条 Home Assistant 连接。设备实体、房间布局、原始信号和生活状态判断规则留在实例里。公开仓提供注册接口和[只读温湿度示例](../addons/sensor-provider-example/)。目前按需读取，没有持续采集、自动注入对话或调度主动消息。

## 按用途取数

从 Cordis 取得 `gateway = ctx.get('fishSoulGateway')`，用 `gateway.registerSensorProvider({ id, read, ... })` 注册。下表的只读接口位于该实例的 `gateway.extensions`。

| 用途 | 调用 | 返回与边界 |
| --- | --- | --- |
| 环境信息 | `readEnvironment(signal)` | 一组有效温度、湿度和光照，缺失时返回 `null`。绘图简报只读这里 |
| 主人状态 | `readOwnerState(turn, signal)` | 已验证的主人 QQ 私聊、Web 主人对话可取整理后的完整生活状态与有效时间 |
| 主动联系判断 | `decideContact({ origin }, signal)` | 返回 `{ kind: 'allow' }` 或 `{ kind: 'defer', until }`，供普通搭话、随性冒泡和主动分享预留 |
| 设备控制 | `gateway.registerOwnerTool(...)` | 沿用主人工具的执行授权，插件只暴露已授权设备的动作和执行结果 |
| 对话场景感知 | `readScene(turn, signal)` | 为当前主人入口整理的状态。房间语音关注当前房间，桌宠关注桌面陪伴。B 站主人私信可使用场景上下文，无工具执行权限 |

管理面板继续通过 `GET /api/plugins/fish-soul/sensors/state` 调用 `readSensors(signal)`。每个提供方的 `read(signal)` 返回完整面板数据，可以包含生活状态。原有的标题、工具名、数据和错误信息格式保持不变。只有需要完整面板数据的代码才应使用这个接口。插件运行在同一受信进程内，这些接口用于区分用途。

## 注册一个提供方

下面用固定的模拟读数展示一个混合提供方。实际插件可将各回调接到同一个私有适配器。

```js
export const name = 'room-example';
export const inject = ['fishSoulGateway'];

export function apply(ctx) {
  const gateway = ctx.get('fishSoulGateway');
  const environment = () => ({
    status: 'ok',
    temperature: { status: 'recent', value: 23.4, updatedAt: new Date().toISOString() },
    humidity: { status: 'recent', value: 48 },
    illuminance: { status: 'recent', value: 150 },
  });
  const until = Date.now() + 60_000;
  const state = () => ({ summary: '刚回家，正在休息', until });
  ctx.effect(() => gateway.registerSensorProvider({
    id: 'room-example',
    title: '房间',
    read: () => ({ ...environment(), ...state() }),
    readEnvironment: environment,
    readOwnerState: state,
    readScene({ channel }, signal) {
      if (channel === 'desktop-pet') return { summary: '桌前光照偏暗', until: Date.now() + 60_000 };
      return state();
    },
    decideContact({ origin }, signal) {
      if (origin === 'casual' && Date.now() < until) return { kind: 'defer', until };
      return { kind: 'allow' };
    },
  }), 'room-example: provider');
}
```

### 环境读数

按注册顺序取第一组有效读数，避免混合不同房间。提供方负责判定新鲜度。整体 `status` 可省略或为 `ok`，每项要求 `status: 'recent'` 和有限数值。温度以 °C、湿度以百分数、照度以 lx 表示。可选的 `updatedAt` 为 ISO 时间字符串。摘要、实体名、无效值和过期读数不会传给绘图。

只有旧式 `read` 的插件仍可提供结构化温湿度。设 `readEnvironment: false` 可关闭此用途。增加任一主人状态、场景或主动判断回调后，需要显式提供 `readEnvironment(signal)` 才能参与环境读取。

### 本轮上下文

`turn` 传入后端已验证的 `{ audience, session }`，沿用 `matchesOwnerAudience` 判断。调用方必须先完成该入口核验，房间语音要求本轮声纹通过。不要采信模型参数、客户端自报身份或仅凭主会话 ID 构造该对象。其他人私聊、群聊和后台主动任务不读主人上下文。提供方仅收到 `({ channel }, signal)`。两个读取接口均返回仍有效的 `{ summary, until }` 数组，未匹配时返回 `[]`。整理后的内容可用于本轮动态上下文，避免放入固定提示前缀。

### 主动判断

`origin` 支持 `companion`、`casual`、`share`。所有 `until` 均为 Unix 毫秒时间戳。多个有效暂缓建议取最晚时间。没有提供方、判断失败或建议已过期时默认允许。主人来信、明确提醒、叫醒和系统通知走各自的投递路径。当前只预留接口。将来由主动任务在到期时重新评估时效，不能将暂缓映射成 outbox 的校验失败，否则消息会被取消。

### 设备控制

注册传感器只提供读数。需要控制设备时，私有插件在同一 Cordis 上下文中注册 DSH 工具和它的主人权限。下面用模拟开关演示接线，`defineTool` 取自宿主的 `@deepseek-ai/dsh-tools`。真实设备、允许操作的目标和在线判断由实例提供。

```js
import { scopedTool } from '@zhaoyue-soul/shared/scoped-tool';

function installLight(ctx, defineTool, device) {
  const gateway = ctx.get('fishSoulGateway');
  const name = 'room_light';
  const definition = defineTool({
    name,
    description: '按主人要求开关指定的灯。',
    parameters: {
      target: { type: 'string', required: true },
      on: { type: 'boolean', required: true },
    },
    output: { schema: { type: 'string' }, render: (_, text) => [{ type: 'text', text }] },
    async execute({ target, on }, exec) {
      if (!gateway.isOwnerToolAuthorized(exec, name)) return '设备操作未获授权。';
      await device.setLight(target, on, exec.signal);
      return '已完成。';
    },
  });
  const source = scopedTool(definition, id => gateway.isMasterPrivateToolSession(id));
  ctx.effect(() => ctx.tools.include(source));
  ctx.effect(() => gateway.registerOwnerTool({
    name, definition, capabilities: ['interactive'],
    authorizeDevice({ arguments: args }) {
      return device.online === true && device.allowedLights.has(args?.target) &&
        typeof args?.on === 'boolean';
    },
  }));
}
```

两个注册使用同一份 `definition`。DSH 在组装提示词前采集工具声明，`scopedTool` 仅向已绑定的主会话展示此工具。实际执行仍需通过本轮来源和设备条件校验。插件启动失败或卸载时，Cordis 会释放它持有的注册，已生成的调用也随之失效。已挂载的主会话会更新工具目录，下一轮即可使用变更后的工具。只把某个名字挂入 DSH 不会获得主人权限。

| 场景 | 可执行范围 |
| --- | --- |
| `interactive` | 主人 Web、主人 QQ 私聊、桌宠、本轮声纹通过的房间语音共享。入口身份由网关验证，允许跨端操作 |
| `morning` | 仅经核实的晨间任务。插件需单独声明，普通定时任务不会继承。已有绘图与发送限制继续生效 |
| 主人 B 站及其派生回复 | 可沿用主人对话的稳定工具声明和上下文，后端禁止执行任何工具 |
| 自主后台、群聊、其他私聊 | 无主人工具权限。普通任务可独立使用自己的宿主工具，`registerToolProgress` 只控制进度提示 |

`capabilities` 可以同时包含 `interactive` 和 `morning`。旧插件的 `channels` 仍兼容，任一原主人交互入口对应 `interactive`，只写 `bili-private` 不授予执行权限。若两种写法并存，以 `capabilities` 为准。

`authorizeDevice({ channel, name, arguments })` 是额外条件。它读取已确认的入口和本次参数，每次校验都要同步明确返回 `true`。不要在里面发起设备操作、网络请求或计费。在线状态改变、回调抛错或返回异步结果时，工具会拒绝执行。若工具还需等待其他服务，在实际发出设备命令前再次调用 `gateway.isOwnerToolAuthorized(exec, name)` 并传递取消信号。

Open Terminal 要求显式指定已授权主机。主机列表优先读取 `desktopPet.trustedHosts`，旧配置依次回退到 `desktopPet.targetHost` 和 `FISH_DESKTOP_TERMINAL_HOSTS`。显式空数组关闭授权。截图和旧工具名 `screen_companion_look` 还要求同一次共享持续有效，后者必须由插件明确注册。启用完整宿主预设时，额外 DSH 工具仅从已识别且运行中的官方模块取得，按实际作用域核对定义。新增私有工具走上面的注册接口。
