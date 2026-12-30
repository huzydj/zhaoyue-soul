# zhaoyue-soul 架构与源码导览

[返回首页](../README.md) · [搭建个人实例](INSTANCE.md) · [配置渠道](CHANNELS.md) · [贡献指南](../CONTRIBUTING.md)

## 1. 先理解主会话

每个实例服务一个 AI 伙伴。一个主人可以从不同入口和它继续同一段对话。比如，你从 B 站发视频，回到房间里再问片尾讲了什么。两次输入可以引用同一段历史。系统按每条消息的实际来源决定可以执行什么操作、该向哪里回复。

DeepSeek Harness（DSH）运行会话、模型和工具。Soul 插件管理身份、角色、记忆、渠道和投递。每个实例有自己的配置、数据和网关，多个客户端可以共用它。

## 2. 从外面看

```mermaid
flowchart LR
    Web["浏览器"] <-->|"DSH Web"| Host["DSH 进程与 Soul 插件"]
    QQ["QQ / OneBot 11"] <-->|"WebSocket"| Host
    Bili["B 站及可选抖音"] <-->|"平台接口"| Host
    Pet["独立桌宠客户端"] <-->|"回环 HTTP / NDJSON"| Host
    Room["房间语音进程"] <-->|"回环 HTTP / NDJSON"| Host
    Room -->|"字幕与口型"| Display["可选 Live2D 显示"]
    Host <-->|"按配置调用"| Providers["模型、语音和视频服务"]
```

最小配置只需要浏览器、DSH 和模型接口。QQ 要有 OneBot 服务，B 站私信由客户端轮询。桌宠和房间共用一个进程内的[桥接插件](../modules/desktop-companion/README.md)，各自持有令牌。桥上的实时回复是 NDJSON。房间[显示程序](../modules/room-station/display/run.py)可独立启动，通过 `POST /command` 接收控制，再通过 `GET /events` 向浏览器推送 SSE。

**源码和实例。** 公开仓提供通用人格、关系成长、记忆与检索、词包、渠道适配器、模型路由、主动陪伴、设备控制、通知和扩展接口。实例保管人格卡、个人关系和词包、凭据、模型选择、设备映射、私有插件、生活判断规则和运行状态。私有安装可以从同级目录引用这份源码。公开仓只按显式配置和实例路径加载资源，单独检出即可使用。

每个实例有独立的数据目录、凭据、网关和端口。角色改名只改变显示和提示中的名字。[`CHARACTER_ID`](../packages/soul-core/lib/storage/instance.js) 仍指向历史数据库里的同一角色。需要多个角色时使用多个实例，避免共用工作区、账号和调度记录。

## 3. 从内部看

### 启动顺序

1. [实例解析](../scripts/instance.mjs)读取路径、模型和开关，从[基础模板](../templates/cordis.patch.example.yml)生成 DSH profile 补丁。[初始化](../scripts/init.mjs)借助 [profile-files.mjs](../scripts/profile-files.mjs)维护插件链接和补丁，首次导入角色卡、词包，按需生成桥令牌。重新初始化会保留已有角色、词包、面板配置和令牌。
2. [启动器](../scripts/start.mjs)验证实例归属、补丁和链接，再启动 DSH 子进程。DSH 按 profile 加载核心、主人历史压缩、词包和已启用的插件。
3. [核心入口](../packages/soul-core/lib/index.js)先挂诊断接口，读取设置，打开数据库，加载角色，再装配渠道。只有启用 QQ 时，[QQ 运行时](../packages/soul-core/lib/channels/qq-runtime.js)才创建 OneBot 客户端和群管理器。随后组装 `ChatGateway`、记忆、检索、轮次上下文和工具策略。
4. 入口先安装宿主事件处理器，再启动网关、后台任务和渠道，挂载面板路由，最后用 `ctx.provide('fishSoulGateway', gateway)` 暴露服务。安装失败时按逆序释放已创建的资源，保留需要登录的诊断接口。

### 一次交互会经过的组件

图中箭头表示调用或数据传递。除实例文件与数据库外，这些组件都在同一个 DSH 进程中工作。

[主循环扩展 v1](../scripts/dsh/README.md)随安装落在项目内的 DSH。宿主在每次请求准备和发送时各提供一次回调，在每步工具结果收尾后、写入 `step/end` 前同步发出结算事件。昭玥在这里清退作废的 QQ 草稿，保证终步重写或沉默时也能保存修正。重试会重新准备请求，一个步骤只结算一次。收件、工具执行、重试调度和恢复仍由 DSH 管理。

```mermaid
flowchart TD
    Adapters["QQ、B 站等适配器"] -->|"规范化消息"| Gate["ChatGateway 与会话绑定"]
    Bridge["桌宠与房间桥"] -->|"查询主人主会话"| Gate
    Bridge <-->|"请求与流式事件"| DSH["DSH 会话与模型"]
    Gate -->|"提交消息"| DSH
    DSH <-->|"事件与工具检查"| Turn["轮次身份、提示词与权限"]
    Turn <-->|"查询与记录"| Memory["流水、记忆与检索"]
    Turn -->|"检查可用能力"| Extensions["实例扩展注册表"]
    DSH -->|"回复事件"| Reply["回复处理与投递"]
    Reply -->|"校验后发送"| Send["QQ 与私信发送端"]
    Gate <-->|"绑定"| State["实例 SQLite 与文件"]
    Memory <--> State
    Reply -->|"QQ 待重发项"| State
```

| 职责与代码入口 | 谁调用它，它依赖什么 | 出问题时可能看到什么 |
| --- | --- | --- |
| [接入平台](../packages/soul-core/lib/channel-runtime.js) | 核心启动客户端，OneBot 事件、B 站私信等通过回调进入网关 | Web 正常，特定平台收不到消息 |
| [维护会话和目的地](../packages/soul-core/lib/gateway.js) | 网关协调渠道、DSH 会话和绑定记录。[gateway-soul.js](../packages/soul-core/lib/gateway-soul.js)接入角色、流水和视频处理 | 新消息另开会话，换绑后旧回复被取消 |
| [确认本轮身份](../packages/soul-core/lib/turn-events.js) | 监听 DSH 事件，[工具策略](../packages/soul-core/lib/tool-policy.js)在调用时复核来源、会话和当前权限 | 能对话，某个入口看不到工具或执行被拒 |
| [组织上下文](../packages/soul-core/lib/agent-sections.js) | 读取角色、[热加载词包](../packages/quirk-pack/)、[召回结果](../packages/soul-core/lib/turn-recall.js)和[提示词片段](../packages/soul-core/lib/prompt-context.js) | 换端后称呼或记忆片段不符合预期 |
| [控制长对话成本](../packages/owner-compaction/) | 在模型读取请求前选取当轮历史，空闲时做结构化压缩，原始事件由 DSH 保留 | 历史过长或压缩后遗漏近期内容 |
| [管理记忆和后台任务](../packages/soul-core/lib/memory-runtime.js) | 串起流水、提炼、媒体入库、向量索引和 `LifeEngine` 的主动任务 | 聊天正常，作品索引、回忆或主动任务滞后 |
| [发送平台回复](../packages/soul-core/lib/gateway-outbound.js) | 消费回复事件，按原始目的地和当前绑定调用平台，可重试的 QQ 消息交给[重发队列](../packages/soul-core/lib/outbox.js) | 模型已答，平台未收到或只收到部分内容 |
| [连接本地设备](../modules/desktop-companion/index.mjs) | 桥访问主会话与 DSH 事件，独立验证请求、回传流式内容和语音 | 网页能聊，桌宠或房间健康检查、验证、播报失败 |

**模型选择有两条路径。** 前台由 [session-models.js](../packages/soul-core/lib/session-models.js)应用会话模型，异步查询以该会话最新选择为准。主人可按[主脑设置](OWNER-BRAINS.md)使用普通 API、ChatGPT SIWC 或 Antigravity ACP。加载订阅提供方与授权使用订阅是两件事。后台由 [background-policy.js](../packages/soul-core/lib/background-policy.js)和 [llm.js](../packages/soul-core/lib/llm.js)按功能、任务选择来源，独立检查授权、重试与用量。诊断时先分清是聊天、提炼还是视频任务，详见[模型分流](BACKGROUND-MODELS.md)。

**原生主聊共用一个请求入口。** [请求适配器](../packages/soul-core/lib/loop-request.js)把同一次 DSH 请求的三个处理步骤放在一起。准备调用时，[订阅路由](../packages/soul-core/lib/siwc-routing.js)选定这一次实际使用的模型。DSH 接纳新消息后，[历史处理](../packages/owner-compaction/live-history.mjs)才选取对话和资料。[桌宠共享](../modules/desktop-companion/companion/main-context.mjs)在发出请求前再检查共享是否有效，只在这次请求里加入画面信息。Sol 的缓存位置按最终顺序计算。换模型重试会重新执行这些步骤。ACP 自己维护对话，另走[独立连接](../packages/soul-core/lib/owner-acp.js)。

[订阅健康检查](../packages/soul-core/lib/siwc-health.js)判断异常、实际回退和恢复。[B 站客户端](../packages/soul-core/lib/channels/bilibili.js)分别跟踪有没有本地凭据、远端验证、续期和轮询连接。抖音在启用后才[动态加载独立适配器](../addons/douyin/index.js)，停用时停止轮询并释放浏览器。通用 WebP 转换只依赖[本地图像转换器](../packages/soul-core/lib/imageconv.js)。

[实际请求记录](../packages/soul-core/lib/model-history.js)按入口和任务保留最近一次调用。发起时显示请求中，结束后把成功、失败或取消写入实例的 `kv`。记录只保存来源、模型、档位、回退原因类别和时间等诊断字段。主聊页面、后台任务页与投递通知分别回答用了什么模型、后台请求结果如何、消息是否送达。

渠道和订阅模块向[主人通知服务](../packages/soul-core/lib/owner-notices.js)上报变化。它先在实例数据库中记录事件，随后处理 QQ 回执、去重、离线补发和有限重试。管理面板读取同一份历史。故障状态与投递状态分别保存，详见[通知与排障](NOTIFICATIONS.md)。

屏幕共享开始时由[视觉路由](../modules/desktop-companion/companion/routing.mjs)选定提供方。[共享授权](../packages/soul-core/lib/desktop-share.js)限制接受画面的普通 API。跟随主聊且命中授权的 SIWC 模型与档位时，主动提问可由主模型直接读图。其他视觉配置先提取文字线索。[桌宠桥](../modules/desktop-companion/bridge.mjs)把用户输入交给 DSH 主会话。[画面上下文](../modules/desktop-companion/companion/main-context.mjs)只随这次请求提供。快捷预设、被动观察与回顾留在共享流程，不继承主人工具权限。

[待确认小结](../packages/soul-core/lib/pending-shares.js)只暂存已结束共享的总结，归属由 DSH 会话和本次绑定共同确定。主人确认保存后才按共享编号写入记忆。同一次共享最多入库一条小结。丢弃小结保留主会话原有问答。

## 4. 跟着一次对话走

### 从 QQ 或 B 站私信到一条平台回复

先分清四件事。**来源**表示这句话从哪里来。**主会话**决定要接着哪段历史聊。**本轮身份**决定当前能读哪些私人内容、能用哪些工具。**投递目标**决定回复去哪儿。它们可能各不相同。

`hub / owner:master` 是唯一主会话绑定。`private:<QQ>` 和 `bili:<UID>` 表示实际聊天地址。主人从 B 站发私信时，网关按账号核对身份、登记本次消息凭据，找到主会话，再将回复送回 B 站。`core.sessions.replyTarget` 可以指定 QQ 作为回复目标，实际生效仍取决于关联与投递条件。改投不改变原授权。

```mermaid
sequenceDiagram
    participant IM as QQ 或 B 站
    participant G as 网关
    participant S as 绑定与流水
    participant H as DSH 会话
    participant T as 轮次与工具策略
    IM->>G: 收到私信
    G->>G: 去重并检查回复条件
    G->>S: 查找会话
    S-->>G: 返回当前绑定
    G->>G: 选择模型并准备媒体
    G->>S: 登记来信与说话人
    G->>G: 为本条消息预留回复
    G->>H: 提交新消息或补充同渠道的对话
    H->>T: 认领消息并核对身份
    T-->>H: 提供上下文和可用工具
    H-->>G: 进度、草稿与最终结果
    G->>G: 复核目标与取消状态
    G->>IM: 发往核准的目标
    IM-->>G: 返回发送结果
```

1. **能不能回。** [QQ 入站](../packages/soul-core/lib/gateway-inbound.js)处理 OneBot 推送和断线补拉。[B 站私信入站](../packages/soul-core/lib/gateway-dm-inbound.js)区分主人、白名单和互关，查询关系后会重读设置。主人账号标记只解决身份问题。QQ 好友可能得到回复，B 站不自动回复的来信仍可能进入流水。
2. **接哪段历史。** [账号关联](../packages/soul-core/lib/account-identity.js)和[会话身份](../packages/soul-core/lib/session-identity.js)按当前配置认人，历史联系人字段不能授予身份。[路由](../packages/soul-core/lib/chat-route.js)和[批处理](../packages/soul-core/lib/inbound-batches.js)保留来源、登录账号、会话归属和目的地。准备期间的撤回、暂停、切换账号或换绑都可能使待处理消息失效。
3. **排队和采纳。** [会话准备](../packages/soul-core/lib/chat-route.js)在打开会话和选择模型前后核对同一份绑定。[网关适配层](../packages/soul-core/lib/gateway-dispatch.js)固定本批消息的会话、绑定和媒体读取范围。[分发器](../packages/soul-core/lib/inbound-dispatch.js)接收这些能力，整理媒体与引用，提交消息给 DSH。[回复状态](../packages/soul-core/lib/reply-turns.js)按消息预约说话人和目的地。直到 DSH 发出 `agent/inbox/claimed` 才建立当轮上下文，排队中的消息不会改写当前回复。另一个入口的消息单独排队。撤回会清除未采纳的预约或阻止已采纳轮次的后续操作。
4. **执行授权。** [轮次入口](../packages/soul-core/lib/turn-events.js)按已采纳消息建立[本轮身份](../packages/soul-core/lib/turn-claim.js)。[工具目录](../packages/soul-core/lib/tool-catalog.js)和[可见性检查](../packages/soul-core/lib/channel-tools.js)在同一配置下保持五个主人入口的名称、说明、参数及顺序一致。[提示词路由](../packages/soul-core/lib/prompt-routing.js)把共享前缀和本轮信息分开。来源、权限、设备、记忆和词包候选进入动态上下文。[执行策略](../packages/soul-core/lib/tool-policy.js)根据真实来源、任务和当前授权复核。声明本身不授予执行权限。
5. **回到正确的平台。** [回复事件](../packages/soul-core/lib/reply-events.js)区分工具进度、未发送草稿和最终结果。子任务回调要匹配父会话、原始绑定和成功的委派调用。[内容处理](../packages/soul-core/lib/reply-content.js)去除隐藏块，处理文字与语音。[QQ](../packages/soul-core/lib/qq-reply.js)和[私信](../packages/soul-core/lib/dm-reply.js)分别投递，分段发送前会再查当前状态。

**主人 QQ 连发时，生成记录和收件结果分开核对。** [QQ 入站批次](../packages/soul-core/lib/inbound-batches.js)按接收顺序采纳消息，整批连续编号图片。[前答处理](../packages/soul-core/lib/qq-reply-drafts.js)按事件编号跟踪每稿。普通补话可以暂存前答，改口或整轮重答会撤下作废稿。Web 保留原始生成记录，模型后续看到的历史会排除作废稿，已执行的工具及结果仍在。

[分段发送](../packages/soul-core/lib/qq-reply-delivery.js)在交给 QQ 之前登记每次尝试。中途插话时立即停发，只有尚未尝试的文字可作为下一轮参考，续答结束后不再带入摘要或日常对话。[投递记录](../packages/soul-core/lib/delivery-history.js)按原稿位置更新历史，只有得到有效回执的文字能作为已发回答。QQ 仍在发送时从其他入口接话，模型临时只看到已经确认的部分，QQ 继续发完。压缩会避开尚未结算的回答。受字数限制省略的前答和去重时移除的段落不计入已发内容。普通断句沿用原有历史。迟到的有效回执可以补记。缺失或重复的回执不触发重发。已进持久队列的消息由队列处理，补发成功后另记流水。

**哪些内容算作已经说过。** DSH 原始事件保留生成过程和工具结果。主人 QQ 和 B 站私信共用[投递记录](../packages/shared/delivery-receipt.mjs)和临时历史。跨端插话只看已经确认的段落，B 站按逐段成功记录，首段失败、后段成功时只留下后段。投递结算后，部分送达的正文按原事件位置写回可见历史。只有尚未尝试的正文可交给引发打断的那一批输入。临时画面和续接提示不构成送达事实。压缩与恢复沿用同一份记录。进程若在渠道请求发出与本地结算之间强制退出，远端结果仍可能未知。

**QQ 断开或换号。** [补拉游标](../packages/soul-core/lib/channels/qq-history.js)按实际登录账号记录时间与同秒消息 ID。[QQ 收件处理](../packages/soul-core/lib/channels/qq-admission.js)管理续接、暂存回执和检索预取。关闭或更换客户端时释放这些状态。没有 QQ 时，主人仍可在其他入口续聊，主动联系先判断是否有可用目的地，系统告警仍写入面板记录。

**附件正文和短期流水分开。** [QQ 附件处理](../packages/soul-core/lib/qq-inbound-files.js)将正文存入 `documentParts`，`m.text` 保留发言和结构摘要。分发时再按整批预算生成供模型阅读的 `promptText`。排查附件时，同时检查模型能否读到正文，以及流水、召回查询和视频任务是否只使用各自允许的内容。宿主接收的历史仍可能含正文，详见[渠道说明](CHANNELS.md)。

**分享视频与发布评论是两条操作。** [gateway-video.js](../packages/soul-core/lib/gateway-video.js)先询问可选的[深看视频插件](../addons/deep-video/README.md)。常规预览可读取视频信息。主人在 QQ 私聊里直接要求针对一条视频留评时，还有独立的[发布路径](../packages/soul-core/lib/browse.js)，会在准备视频提示时触发。[入站调度](../packages/soul-core/lib/inbound-dispatch.js)把原消息仍然有效的检查传到[B 站客户端](../packages/soul-core/lib/channels/bilibili.js)。预览后、生成评论后和发起 HTTP 请求前都要确认消息未撤回、主人和账号仍匹配、会话绑定仍有效且未暂停。请求一旦发出，本地撤回无法保证取消。

深看视频插件内的 [video-shares.mjs](../addons/deep-video/video-shares.mjs)负责分享任务，[video-service.mjs](../addons/deep-video/video-service.mjs)负责外部服务，[watch.mjs](../addons/deep-video/watch.mjs)分析画面与字幕，异步结果按原请求返回。

**发送失败时。** QQ 对明确未发出的可重试项使用[持久队列](../packages/soul-core/lib/gateway-outbox.js)。重连后要核对本机账号、目的地、来源和原绑定。普通回复、作品入库回传、视频回传、CLI 回调、定时提醒各自保留投递依据，旧提醒还需要可核对的回执。结果未知的发送需要人工核实，避免重复发出。DSH 已生成回复、平台已接收、流水已记录是三个可分别检查的状态。

### Web、桌宠和房间如何继续同一段对话

[绑定管理](../packages/soul-core/lib/owner-bindings.js)关联真实 DSH 根会话和 `chat_session`。会话 ID 指向历史，绑定行 ID 指向这次关联。首次建联时，绑定行与主会话指针一起提交。[SessionRuntime](../packages/soul-core/lib/session-runtime.js)统一恢复、发布和释放内存中的绑定，并让同一会话的并发打开请求共用一次准备工作。各入口仍独立验证来信。平台上下线、换号和设备连接都保留主会话，只有主人明确换绑才切换历史。升级时只采纳能证实归属的旧绑定，有歧义时等待主人选择。查看[迁移说明](MIGRATION.md)。

| 入口 | 提交与校验 | 什么情况下记入短期流水 |
| --- | --- | --- |
| Web | DSH 直接接收输入，核心核对已绑定的根会话与当前轮次 | [recordWebReply](../packages/soul-core/lib/turn-events.js)在轮次正常完成、收到有效答案且身份仍然有效时记录问答。绑定前的消息留在 DSH 历史中 |
| 桌宠 | [桥](../modules/desktop-companion/bridge.mjs)核对设备令牌、请求、正文和主会话，再将已验证的输入关联到当前召回 | 共享中主动问答和普通语音均走主会话，回答仅交给桌宠 |
| 房间语音 | [语音进程](../modules/room-station/voice/assistant.py)负责唤醒、说话人验证与播放。客户端用房间令牌请求转写，拿到文本后再单独提交对话。桥核对请求 ID 和本次声纹验证结果 | 成功完成并通过房间校验后，[本地轮次记录](../packages/soul-core/lib/turn-context.js)写入文本问答。语音合成和播放还有独立的结果 |

桥按请求 ID、渠道、正文和会话绑定记录回执。桌宠与房间共用后端，各自使用单独令牌。音频占用覆盖采集、播报与尾音，靠心跳续期。桌宠正在录音或播报时，房间不再接收同一段话。只开着共享且桌宠空闲时，房间仍可正常唤醒。共享结束、心跳过期或换源会让待执行的读屏操作失效。

### 主人入口与实际权限

| 发起方 | 对话 | 工具执行 |
| --- | --- | --- |
| 主人 Web、QQ、桌宠、当句验声的房间语音 | 同一个 DSH 根会话与主人记忆 | 共用实例允许的主人工具。操作电脑须指定已授权主机，截屏还需当前有效共享。QQ 文档只认原消息凭据，语音设置提醒沿用语音确认规则 |
| 主人 B 站私信及其视频后续 | 保留记忆、关系、视频预览、深度分析与主聊能力 | 本轮、重试、回退和视频派生均禁止模型发起工具调用。视频接收与分析由已配置的入站处理完成 |
| 访客私聊、群聊、未验证语音 | 访客与群用独立会话，未验声语音不进主会话 | 不继承主人工具权限 |
| 定时、主动搭话、任务回调 | 用各自的任务来源和目标 | 仅使用该任务原有授权，不能通过投递目标借用主人身份 |

[主聊路由](../packages/soul-core/lib/siwc-routing.js)在请求前决定模型。DSH 恢复会话时会沿用上一条请求头。为避免沿用临时备用 API、桌宠思考强度或视频摘要模型，路由记录最近一次实际写入的临时选择。再次进入同一绑定时，只有请求序号、时间与模型都吻合且之后没有手动选择，才恢复原先的选择。跟随默认模型的会话使用最新配置。详见[模型与回退](OWNER-BRAINS.md)。

同一轮的请求凭据和回退进度按 `AbortSignal` 管理。新请求取代旧请求后，迟到的结果不能消费新凭据。模型临时选择跟随会话。[压缩插件](../packages/owner-compaction/index.mjs)按代理管理空闲任务和释放，[摘要请求](../packages/soul-core/lib/siwc-summary.js)使用单次凭据，并校验所属网关。取消或已部分输出时不会重发摘要。

### 跨入口连续对话与缓存

开启「精简历史提示」时，[历史投影](../packages/owner-compaction/history.mjs)从首次请求就使用 `[桌宠]` 或 `[房间语音]` 和原话。[本轮上下文](../packages/soul-core/lib/prompt-context.js)携带当前设备的回复规则。声纹、工具授权和撤回仍按原始事件核对。屏幕共享附带的画面说明只进入当次请求，包括工具续答。结束共享后会移除画面说明，下一轮可能需要一次全量发送。

[QQ 资料](../packages/owner-compaction/document-history.mjs)在连续的主人 QQ 私聊中保留本轮接收的文件、引用和合并转发，方便直接追问。首次切到其他入口时，原文及配图收为结构摘要，文档工具的结果也会收起。这一步可能需要全量请求。之后各端沿用同一份摘要，回到 QQ 追问时可用 `read_inbox_doc` 按 `history:序号` 读回当前会话仍保留的内容。超长文件继续用预览中的文档 ID 分页。工具执行时会复核当前主人 QQ 私聊、主会话及绑定。索引本身不授予权限。重启后根据会话里实际的发言顺序恢复，不另存一份正文。压缩移走原消息后，若没有有效的文档 ID，需重新引用或转发。

日间主动搭话通过本轮校验后沿用主人聊天的工具声明和搜索说明，后台仍拒绝执行工具。模型切换提示按所属请求的实际模型处理。宿主在末尾追加新规则时保留旧快照，真正替换历史时才提前整理。更换模型或工具、恢复会话、压缩、图片退出和共享结束都可能引起全量请求。

[主会话历史整理](../packages/owner-compaction/live-history.mjs)尽量把旧图和运行快照放到同一步处理。订阅连聊默认保留本轮和此前 3 轮的原图，之前已带入的图片可继续保留到快照清理、请求设置变化、压缩或连续请求间隔达到 10 分钟。这个间隔是本地整理策略，服务端的缓存有效期可能不同。运行快照默认保留 6 份，多步工具续答可临时多留 4 份。普通 API 沿用分批整理。将「近期保留原图」设为 0 可关闭按轮次清理。QQ 私聊图片和工具续读的配图共用订阅请求的 [32 张及编码后共 20 MiB 的限制](../packages/soul-core/lib/siwc-images.js)，重复图片按出现次数计，超限时优先留下新图。整理仅影响请求副本中的图片表示，原始附件记录保留。

在面板「全渠道实时监控」中分别看两个指标。**供应商缓存复用**按有完整用量回执的步骤汇总读缓存 Token 和输入 Token。**SIWC 增量续传**统计沿用上一响应的步骤占比，分母包含记录到的 HTTP 步骤。即使走全量请求，供应商仍可能命中缓存。展开最近步骤可看传输方式、未续传原因、首次变化的输入序号（从 1 起，含工具和上下文）、从上次请求退出的图数、本步清理的快照数、转为摘要的资料条数和 QQ 追问时临时读回的条数。工具分页按成功返回的页数计。缺少对照或回执的字段显示为「—」。这些计数帮助定位同一时刻的变动，不能据此推断服务端具体在哪个 Token 停止复用。诊断不记录正文、图像、会话标识或工具参数。

### 记忆召回与整理

查询文本由[自动召回](../packages/soul-core/lib/automatic-recall.js)准备。长期记忆、作品见闻和[词包索引](../packages/soul-core/lib/quirk-index.js)共享同一条可用的 BGE-M3 查询向量。词条向量在后台按变化更新。无法提供向量时仍有关键词和冷却判断。见[词包与表达](QUIRKS.md)。

[聊天流水](../packages/soul-core/lib/chat-journal.js)按实际发言入口保存。主会话空闲压缩前，[网关](../packages/soul-core/lib/gateway-soul.js)会尝试整理各入口的待处理记录，超出时间预算的部分留给后台继续。完成的主人问答可用于整理[作品进度](../packages/soul-core/lib/media-memory.js)和[共同经历与念头](../packages/soul-core/lib/together.js)。主人在其他入口继续询问时，也能取回相关片段。桌宠和房间只采用通过验证且属于同一次请求的完整问答。主会话暂时不可用时仍能完成整理，恢复绑定后才能查看相关旁注。换端不会给后台任务增加订阅或工具权限。

## 5. 配置和数据放在哪里

### 先看启动器，再看面板

- **选择实例。** 启动器先取 `--config`，其次取 `ZHAOYUE_CONFIG`。相对资源路径按配置文件所在目录解析。数据目录依次优先使用 `--dsh-home`、`DSH_HOME`、`stateDir`，默认是配置旁的 `state/`。进程环境优先于配置旁的 `.env`。
- **生成宿主配置。** 顶层 `model`、`providers`、`bridge`、`addons` 和 `dsh` 等决定 DSH 加载什么。改动影响 profile 时重新运行 `npm run init` 并重启。房间 Python 程序直接读取实例 JSON 和自己的进程环境。
- **合并核心设置。** 使用实例 JSON 时，从低到高依次是宿主插件配置与默认值 → [核心模板](../templates/config.example.json) → `settingsSource` 允许导入的分区 → `core` → 数据目录下的 `fish-soul-config.json` → 明确支持的环境变量覆盖。对象递归合并，数组整体替换。面板只写本地覆盖文件，不回写模板或导入来源。见[共享解析](../packages/shared/instance.mjs)与[核心设置](../packages/soul-core/lib/core-settings.js)。

### 对话历史、短期流水与长期记忆

下表中的相对路径从实际数据目录（`DSH_HOME`）算起。核心数据库位于 `fish-soul/soul.db`。一次交互可能在多个位置留下不同记录。

| 数据 | 保存位置和写入者 | 使用方式 |
| --- | --- | --- |
| 宿主会话 | DSH 自己的会话事件、附件和排程 | 恢复会话，构造模型历史。未绑定的 Web 对话也可能在这里 |
| 角色与词包 | `fish-soul/persona.json` 或 `persona.png`，`quirks/*.json` | 初次导入后修改实例副本。词包在组装提示词时重读 |
| 身份与绑定 | [会话映射](../packages/soul-core/lib/storage/sessions.js)与[人员记录](../packages/soul-core/lib/storage/people.js) | 确认会话归属，结合当前账号和本轮凭据判断身份 |
| 短期流水 | [chat-journal.js](../packages/soul-core/lib/chat-journal.js) 写入 `owner_stream` | 按渠道、说话人和来源取近期内容。表名沿用历史命名，也可包含其他聊天。自动提取关闭时写入的普通记录不会在日后打开开关时自动补提取 |
| 长期记忆与待办 | [tools-core.js](../packages/soul-core/lib/tools-core.js) 的显式记录、[soul-memory.js](../packages/soul-core/lib/soul-memory.js) 的提炼等写入 `memory`、`pending` | 重复写入保留手动锁定的重要度，只允许收紧隐私。群聊提炼排除私密候选，召回时限定人物与可见范围 |
| 作品与索引 | `media_work`、`media_chunk`、`media_ingest_job`、`vec` 和 `media_vec` | 作品正文分段、消化任务与检索索引各自维护 |
| 投递与设备回执 | QQ 待重发项在 `outbox`，桥默认另用 `desktop-pet.sqlite` | 追踪发送、请求冲突和重放。内存里的本轮授权随轮次或进程结束而失效 |

[聊天归档](../packages/soul-core/lib/chat-archive.js)、DSH 会话、桥回执和附件各有自己的存储。仅复制主库无法恢复整个实例。参见[整实例备份与恢复](RECOVERY.md)、[迁移](MIGRATION.md)和[时区与日界](TIME.md)。

存储目录 `fish-soul`、角色卡的 `data.extensions.fish_soul`、部分消息来源标识和 `/api/plugins/fish-soul` 保留了兼容格式。项目名、角色名与这些存储或协议标识可以不同。

## 6. 按目标找到代码

从[启动装配](../packages/soul-core/lib/index.js)可以顺着回调追到网关、渠道和面板。网关在接收消息前建立词包、主人通知和订阅检查服务。入站批次拿到自己的媒体读取和交付操作。工具执行仍须核对本轮来源、取消状态和有效授权。

跨包调用使用[包清单中的公开入口](../packages/soul-core/package.json)。插件从 `@zhaoyue-soul/core/sdk` 取服务与常量，确实需要自行构造网关的宿主从 `@zhaoyue-soul/core/gateway` 取 `ChatGateway`。只做语音文本清理时使用 `@zhaoyue-soul/shared/voice-text`。`@zhaoyue-soul/core/voice` 提供语音能力，`/conversation` 提供历史配置，`/compaction` 提供压缩所需的接口。初始化与配置校验走 [CLI 接口](../packages/soul-core/lib/cli/)，渠道扩展走 [channel-kit](../packages/soul-core/lib/channel-kit.js)，通用协议解析与宿主查找放在 [shared](../packages/shared/)。

[开库与迁移](../packages/soul-core/lib/db.js)只在实例启动或创建独立参考库时执行。直接读历史的程序可以把只读数据库连接交给 [observer](../packages/soul-core/lib/observer.js) 的 `readOwnerSession`。它区分已绑定、未绑定和需重新选择，不改写绑定。执行主人工具时使用[运行中的会话绑定](../packages/soul-core/lib/session-binding.js)。[共享小结](../packages/soul-core/lib/storage/companion-summaries.js)在事务中按角色、主人和共享 ID 去重，已经遗忘的记录也能阻止旧文件重放。

面板的 [HTTP 入口](../packages/soul-core/lib/routes.js)负责宿主准入、初始化状态和请求分发。[路由目录](../packages/soul-core/lib/panel/routes/)按功能组织，设置项从 [settings.js](../packages/soul-core/lib/panel/routes/settings.js) 查找。DSH 从 `./client` 导出位置查找同目录的 `client.*.js` 分块。移动这些资源时需要同步更新宿主入口。

| 我想做什么 | 从哪里开始 |
| --- | --- |
| 调整角色、相处方式和历史长度 | [示例角色](../templates/persona.example.json)、[关系设定](../packages/soul-core/lib/owner-relationship.js)、[历史选择](../packages/owner-compaction/history.mjs)。改系统提示或工具清单前读[缓存指南](CACHE-PREFIX-GUIDE.md) |
| 查换绑后为什么没有续聊 | [session-owner.js](../packages/soul-core/lib/session-owner.js) 协调宿主，[session-runtime.js](../packages/soul-core/lib/session-runtime.js) 管理会话准备，[session-binding.js](../packages/soul-core/lib/session-binding.js) 验证当前绑定 |
| 改 QQ 的收信、附件或群聊 | [OneBot 连接](../packages/soul-core/lib/channels/snowluma.js)、[消息规范化](../packages/soul-core/lib/channels/onebot.js)、[入站附件](../packages/soul-core/lib/qq-inbound-files.js)、[群消息](../packages/soul-core/lib/qq-group-inbox.js) |
| 调整 B 站私信、视频和互动 | [私信轮询](../packages/soul-core/lib/channels/bili-inbox.js)、[平台请求](../packages/soul-core/lib/channels/bilibili.js)、[浏览与评论](../packages/soul-core/lib/browse.js)、[深看视频](../addons/deep-video/)。身份与回复范围见[渠道设置](../packages/soul-core/lib/channel-settings.js) |
| 查桌宠或房间为什么听不到回复 | [桥的语音处理](../modules/desktop-companion/voice.mjs)、[语音接口](../packages/soul-core/lib/voice.js)、[提供方](../packages/soul-core/lib/voice-providers/)、[房间客户端](../modules/room-station/)。分开检查转写、聊天、合成和播放 |
| 改主动联系或延迟回复 | [主动任务](../packages/soul-core/lib/gateway-proactive.js)、[排程校验](../packages/soul-core/lib/scheduled-delivery.js)、[视频回传](../packages/soul-core/lib/video-reply.js)、[CLI 回传](../packages/soul-core/lib/cli-reply.js) |
| 增加面板项、模型或搜索能力 | [Web 路由](../packages/soul-core/lib/routes.js)、[渠道面板接口](../packages/soul-core/lib/panel/routes/channels.js)、[模型提供方](../scripts/model-providers.mjs)、[可选搜索插件](../packages/web-search-routing/) |
| 只在个人实例里加功能 | 按[实例指南](INSTANCE.md)用 `dsh.bundles` 声明本地插件包，用 `dsh.overlayFile` 加载补丁。内置可选插件用 `addons` 配置 |

### 插件如何接入

插件通过 Cordis 获取本实例的 `fishSoulGateway`。在 `ctx.effect` 中返回注册方法给出的清理函数，卸载时释放。注册表随网关关闭。独立 SDK 的 `globalExtensions` 只供脱离运行中网关的调用方使用。下面的方法定义在[扩展注册表](../packages/soul-core/lib/extensions.js)。

| 接口 | 用途与示例 |
| --- | --- |
| `registerChannelBridge(kind, handlers)` | [桌宠与房间桥](../modules/desktop-companion/index.mjs)接入请求验证、轮次与工具检查 |
| `registerOwnerTool({ name, definition, role, capabilities, authorizeDevice, compactPrompt, slow, quietProgress })` | [CLI](../addons/cli-bridge/)、[绘图](../addons/character-draw/)与传感器声明主人工具和用途，还需向 DSH 注册实际工具 |
| `registerToolProgress({ name, slow, quietProgress })` | 普通工具设置进度提示，不改变权限。主人 QQ 私聊的 `slow` 可延迟发一次等待消息，`quietProgress` 优先抑制进度提示 |
| `registerSensorProvider({ id, title, read })` | 注册只读数据来源。面板和其他插件可以调用 `gateway.extensions.readSensors(signal)` |
| `registerNoticeHook(name, handler)` | 订阅 `siwc-limit` 等结构化运行通知 |

扩展把注册给 DSH 的同一份工具定义作为 `definition` 传入。`interactive` 供四个可执行主人入口使用，`morning` 只授予已验证的晨间任务，绘图还要核对当前排程 ID。旧插件可继续声明 `channels`。普通后台任务不继承主人工具权限。卸载、替换同名工具或变更排程后，旧调用不会转交给新实现。

[宿主工具检查](../packages/soul-core/lib/owner-host-tools.js)核对允许的 DSH 模块、实际挂载和工具定义所在的作用域。升级 DSH 或 Cordis 时要复验可选子插件和 MCP 的注册与卸载。无法确认来源时拒绝执行。[设备检查](../packages/soul-core/lib/device-policy.js)另行核对主机、共享与插件的同步授权回调。接入新设备可参考[扩展示例](SENSOR-EXTENSION.md)。

### 房间感知的现有基础和边界

已实现的是按需读取。[示例插件](../addons/sensor-provider-example/index.mjs)只读查询 Home Assistant 的温湿度记录，并报告数据是否过期。管理面板通过 `GET /api/plugins/fish-soul/sensors/state` 获取读数，[绘图插件](../addons/character-draw/index.mjs)也可以在准备画面描述时读取。仅注册数据来源不会自动生成模型工具。示例插件默认还注册 `room_sensors` 工具，执行时调用 `isOwnerToolAuthorized`。将插件的 `exposeTool` 设为 `false` 可关闭这个工具。[机器状态插件](../addons/machine-senses/)读取的是 Linux 主机指标。

持续感知还处于接口阶段。私有 HA 适配器可以共用连接，保留实际实体、原始读数与个人状态融合规则。上层提供[五类用途](SENSOR-EXTENSION.md)：环境读数、主人状态、主动联系判断、设备控制、当前对话场景。主人和房间可以使用经过整理的生活信息，绘图只消费相关环境值。`decideContact` 目前保留 `allow` 和带截止时间的 `defer`，没有启用新的暂缓队列。明确提醒、叫醒和系统故障通知独立投递。

## 7. 修改时要守住的边界

1. **每次操作都看当下的身份。** 跨端历史可以共享，但来自群聊、访客、委派任务或过期绑定的消息不能继承主人操作权限。隐藏工具与执行时检查各有作用。
2. **区分草稿、发送与回执。** 取消本地任务无法撤销平台已经接受的消息。改异步任务时，请覆盖暂停、换绑、撤回、部分成功与结果未知等情况。
3. **按实例隔离数据。** 不把真实账号、声纹、模型、私有插件或运行库作为仓库测试素材。迁移前做冷备份，避免直接修改运行中的 SQLite 或让两个网关共用同一个数据目录。
4. **同时验证静态依赖和运行路径。** `npm run test:quick` 与 `npm test` 都会执行[静态依赖检查](../scripts/check-core-modules.mjs)。它检查工作区包、命令行脚本和房间显示端的生产 JS 模块，覆盖循环导入、跨包声明和对 `gateway.js` 的直接引用。测试、第三方内嵌代码、动态导入和运行时回调不计入静态依赖图。

按[贡献指南](../CONTRIBUTING.md)准备 Node.js 24（至少 24.22.3）、依赖和独立测试环境。安装 Python Playwright 与 Chromium 后，可运行 `python3 scripts/smoke-web.py` 验证 Web 绑定，或加 `--addons --models` 覆盖桥、房间、传感器和模型分流。浏览器验证使用临时目录、回环端口、模拟模型和合成消息。发布前运行 `npm run sanitize-check`，并人工核对新增文件。
