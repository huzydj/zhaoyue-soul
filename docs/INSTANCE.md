# 用一个配置文件搭建个人实例

代码、实例配置和运行数据可以放在三个不同的目录。公开仓库包含默认模板、DSH 依赖锁和测试。个人目录保存模型选择、账号、设备路径和数据库。新用户先跑 Web，房间语音、桌宠、传感器、QQ 等按需加。

## 先跑通 Web

Windows 请看[原生与 WSL2 手测指南](WINDOWS-TEST.md)。以下步骤面向 Linux，使用 Node.js 24（至少 24.22.3）和 npm，从仓库根目录执行。首次安装使用新目录。若目录已存在，先核对实例路径再继续。每个新终端都要设置同一个 `ZHAOYUE_CONFIG`，或在 npm 命令之后传 `-- --config /绝对路径/instance.json`。

```sh
npm ci
umask 077
mkdir -p "$HOME/.config"
export ZHAOYUE_CONFIG="$HOME/.config/zhaoyue/instance.json"
mkdir "$HOME/.config/zhaoyue" &&
  cp templates/instance.example.json "$ZHAOYUE_CONFIG" &&
  npm run init
```

1. 在配置旁的 `.env` 设置 `ZHAOYUE_API_KEY`。使用其他兼容服务时，一起调整 JSON 的 `model.baseURL`、`id`、`api`、`input` 和上下文上限。模板里的模型名需要与服务商实际开放的型号一致。
2. 运行 `npm run init`、`npm run doctor`、`npm start`。检查命令只验证本地配置和可见的文件，不试发消息，不测试登录、额度和端口。
3. 打开终端打印的带登录凭据的链接。先在新会话发一条普通消息，等这一轮结束，点会话标题栏的 **绑定主会话** 并确认。下一轮可让它记住一条测试偏好，再提问验证。首次绑定前的内容不会补录成主人流水。
4. `owner:master` 绑定一条真实的 DSH 对话。接入或停用 QQ、B 站、桌宠和房间不会更换这条对话。主人明确改选另一条 DSH 对话时，才使用换绑功能。新实例使用公开示例角色。已有实例若人格卡无法读取，需要从自己的备份恢复。

修改模型、插件、桥监听参数或宿主清单后，重新运行 `npm run init` 再启动。已手改生成的补丁时，初始化会要求先处理冲突。`--force` 会重建受管理的 profile 补丁、受管理 `package.json` 及由 `init` 复制的实例级补丁（使用前建议先备份手改文件），同时保留角色卡、词包、面板设置和令牌。实例根目录由 `.zhaoyue-instance` 标记，旧工程的运行目录不能用来初始化。

## 配置在哪里生效

| 字段 | 作用 |
| --- | --- |
| `stateDir` | 默认是实例文件旁的 `state`。命令行 `--dsh-home` 和环境 `DSH_HOME` 可以覆盖。切换实例前确认未遗留旧值。 |
| `web.host`、`web.port` | 默认 `127.0.0.1`、`3080`。临时 Web 验证可传 `--port 0`。 |
| `model`、`providers` | 生成 DSH 提供方、默认模型、压缩模型和委派模型。默认提供方名为 `primary`。同一家可用 `model.extraModels`，其他提供方可用 `providers`。`apiKeyEnv` 填环境变量名。 |
| `core.chatModels`、`core.backgroundModels` | 分开选择会话、功能和具体任务的模型。用 `npm run doctor -- --models` 离线预览，详见[模型分流与深看视频](BACKGROUND-MODELS.md)。 |
| `siwc`、`core.ownerBrain` | 订阅插件和主人路由分别启用。详见[主脑配置](OWNER-BRAINS.md)。API 凭据与订阅登录相互独立。配置了 API 后，订阅故障可能产生 API 费用。 |
| `personaFile`、`quirksDir` | 仅在首次初始化时导入 JSON 或 PNG 人格卡和 JSON 词包。之后编辑数据目录里的角色卡和[运行词包](QUIRKS.md)。重新初始化不会恢复已删除的词条。 |
| `core` | 见[核心模板](../templates/config.example.json)。默认关闭外部消息、主动搭话、自动提取和语音。显式记忆、文字检索和主人流水可独立工作。 |
| `addons` | 插件 ID 到布尔开关或插件配置的映射。只接受下文列出的内置扩展。 |
| `panel.units` | 可选。由实例维护者指定面板允许读取状态或日志的 systemd 用户单元。默认不读取宿主服务。 |
| `bridge`、`room` | 桌宠与房间共享回环监听，分用两个令牌。语音和显示分别启动。模板默认关桥。用 `npm run init -- --with-bridge` 开桥后实例会记住选择。显式设置 `bridge.enabled` 优先，设为 `false` 时请去掉开桥参数再初始化。 |

实例的资源路径按 JSON 所在目录解析，可用绝对路径或 `~/`。模板、旧设置的选定分区、`core`、面板保存的 `stateDir/fish-soul-config.json` 依次覆盖。环境变量可覆盖模型地址、ID、嵌入服务与语音凭据，详见 [环境样例](../.env.example)。对象递归合并，数组整体替换。所有设置文件都只应来自可信来源。

本项目的启动器把所选数据目录设为绝对路径 `DSH_HOME`。直接从 DSH 加载插件时也建议显式指定这个变量。省略时，核心、词包、绘图、视频队列和 CLI 任务使用宿主默认目录 `~/.dsh`。独立运行多个实例时，请给每个实例指定不同的目录。

- NapCat 的 `config/` 与 `qq/` 放在同一个目录下，默认是 `$DSH_HOME/napcat`，也可在私有环境中指定绝对路径 `ZHAOYUE_NAPCAT_DIR`。运行 [Compose 样例](../templates/deploy/README.md) 前要给 Compose 显式设置同一变量。独立加载插件且没有这两个变量时，仍兼容旧的 `/opt/docker/napcat/data/qq`。
- [网页读取](#网页读取)的本机正文提取服务可沿用 `$DSH_HOME/web-fetch.key` 普通文件，建议权限 0600。云端服务的密钥在面板单独填写。

若已持有旧格式的角色和配置，先把角色、词包和要复用的设置分区复制到私有实例目录。下面的路径均指向实例自己的文件，安装与运行无需相邻的上游仓库。程序只读列出的分区，不回写来源。允许的分区是 `voice`、`embedding`、`behavior`、`conversation`、`retrieval`、`slang`、`growth`。只列来源里确实存在的键。`settingsSource` 在启动时读取，保留此字段时须保留对应的文件。文件可能含凭据，建议权限设为 0600。上游之后新增的角色、词包、设置、会话与记忆需要单独核对。

```json
{
  "personaFile": "./resources/persona.json",
  "quirksDir": "./resources/quirks",
  "settingsSource": {
    "path": "./resources/settings.json",
    "sections": ["voice", "embedding", "retrieval", "conversation"]
  }
}
```

回复开头的角色称呼按角色卡名称和当前渠道的 `callNames` 清理。沿用旧别名时，把仍需识别的名字填入相应渠道（例如 `core.qq.callNames`），它们也会用于判断群聊点名。角色卡沿用 `data.extensions.fish_soul`，只有明确设置 `ownerRelationship` 为 `longterm-partner` 才会引入恋人相关语气。普通伙伴也可以保存和使用相处约定。迁移身份、聊天、作品、向量、排程与回执请按[冷副本预检](MIGRATION.md)处理。

## 改一个配置时先看哪一层

`npm run doctor -- --sources --models` 按当前启动环境显示模型路由、主脑与语音等常用字段的来源、当地与角色时区、有效检索上限及本机重排状态。左侧来源优先。它不打印密钥值，也不发模型请求。动态插件、供应商名及第三方字段不做全量校验。已知字段的拼写提示不会直接改写配置。

面板的主脑页会列出每项本机覆盖与继承值。可逐项恢复继承，另一个窗口保存后应刷新再操作。调整房间或桌宠档位不会顺带固定路由与默认档位。恢复继承与清空模型选择含义不同，前者移除本机字段，后者可显式保留空选择。个人后台订阅授权走原来的单独流程。

主聊使用订阅时，可单独选择订阅模型并保留其他厂商的会话 API。只有 OpenAI 提供方的主聊或显式备用可直接提供订阅模型名称。主聊使用 ACP 时，B 站主人私信直接使用会话 API，禁止调用工具。对照「配置与回退顺序」和「最近主聊请求」区分配置与实际请求。订阅异常和恢复见[系统通知](NOTIFICATIONS.md)。

| 实例字段 | 生效范围 |
| --- | --- |
| `web.publicUrl`、`web.trustedHosts`、`web.tlsCert`、`web.tlsKey` | 可配置反代公开 URL、可信主机数组及 TLS 路径。启动参数优先，重复的 `--trusted-host` 替换整个数组。只填写实际需要的主机，URL 不含用户信息、查询或片段。 |
| `timeZone`、`roleTimeZone` | [时区与日界](TIME.md)。当地默认上海，角色默认跟随当地。 |
| `core.commandAliases` | QQ 管理指令的裸别名。新模板使用 `["soul"]`。旧配置省略此项时仍接受旧别名，提示优先显示 `/soul`。可填自定义名称，或用 `[]` 停用。 |
| `retrieval.rerankPort` / `core.retrieval.rerank.baseURL` | 支持本机端口（1024–65535，由 `retrieval.rerankPort` 或环境变量 `ZHAOYUE_RERANK_PORT` 指定）或在面板/配置填写自定义 HTTP(S) 重排地址（`/rerank` 或 `/v1/rerank`，优先级高于端口）。未配置时不联系重排服务；启用远程重排时会向目标服务发送检索词和候选记忆文本。 |
| `core.retrieval.ownerTopK`、`ownerCharBudget`、`ownerFallbackTopK` | 主人自动召回默认 3 条、550 字符、回退 2 条。前后两个范围均为 0–8，字符为 0–4000。与全局 `topK`、`tokenBudget` 取更小值，回退数不超过有效条数。作品、近期小结和手动搜索另计。 |
| `localVideo.maxMiB`、`localVideo.maxSeconds` | QQ 本地视频及作品导入共享预算，默认 32 MiB / 120 秒，最高 256 MiB / 1800 秒。启动时环境变量 `ZHAOYUE_LOCAL_VIDEO_MIB`、`ZHAOYUE_LOCAL_VIDEO_SECONDS` 分别优先于实例文件里的 `localVideo`。两者都要求正整数，留空或超上限会阻止启动。不需要覆盖时请删除相应环境变量。面板「模型 → 上下文与搜索 → 联网搜索」保存的单项立即生效并在重启后保留，其他设置的保存不影响它。未在面板设置的项继续沿用启动配置。链接分镜与放大区间独立。 |
| `room.voice.arrayPlaybackGain`、`playbackGain`、`duckRatio`、`bargeIn` | 分别控制阵列播放增益、其他播放增益、压低比例和打断，默认 0.12、0.20、0.25 和开启。`npm run room:voice -- --no-barge-in` 仅影响本次启动。 |
| `panel.backupDir` | 可选，指向[整实例备份库](RECOVERY.md)。仅在声明的状态目录展示最近日包和交付回执。面板只读元数据，完整摘要由巡检核对。 |

## 主会话与提醒

纯 Web 或桌宠可以列出、创建和管理本地 DSH 日程。没有配置主人 QQ 时，未指定投递渠道的提醒在主会话触发，不会推送到手机或播放到房间。设置了主人 QQ 的实例默认向主人 QQ 私聊投递。想只在主会话中触发，可以明确说“创建本地日程，十分钟后提醒我喝水”。

- 需要发到 QQ 时，先启用 QQ 并设置主人号码。临时掉线不改投其他账号。更换投递方式时先核对旧任务，再取消并新建。
- 房间语音需要本句声纹通过、启用语音写提醒并具备 QQ 目的地。支持明确的单次提醒，以及 15 分钟内修改或取消最近一条语音提醒。完整列表在 Web 主会话查看。
- B 站主人私信和视频回传可以讨论日程内容，无法执行工具。

## 主人会话压缩

在面板搜索「主人会话压缩」即可修改。面板里的等待时间按秒填写，[实例示例](../templates/instance.example.json)的 `core.conversation` 用毫秒。以下是未配置时的默认值，已有实例显式保存的设置继续生效。

| 触发条件 | 默认行为 | 配置项 |
| --- | --- | --- |
| 常规空闲 | 估算达到 64,000 token，空闲 900 秒（15 分钟）后尝试整理 | `idleThreshold`、`idleDelayMs` |
| 高压空闲 | 估算达到 128,000 token，等待缩短至 10 秒 | `pressureThreshold`、`pressureDelayMs` |
| 发前强制 | 包含当前问题的估算用量达到本次有效窗口的 80%，发送前先尝试整理 | `emergencyPercent` |

**限制主聊窗口**。`contextLimit` 默认 `0`，跟随模型。填 `100000` 时，即使模型支持 100 万 token，也按 10 万预算对主聊请求做检查。每次回退都会重新取本次模型窗口和设置值中的较小值。给回复和摘要留空间时，强制线可能提前。常规阈值最多为强制线的 80%，高压阈值最多为强制线的 90%。按默认输出预算，10 万窗口下三档分别为 64,000、72,000、80,000 token。面板保存后显示按自定义上限计算的预估值。开启自定义上限后，压缩失败且预留回复后仍放不下的主聊请求会停止。可以缩短输入、手动 `/compact` 或调整上限。

**如何等待**。本轮完成或恢复会话后开始计时。高压等待不会超过常规等待，填 `0` 可立即检查。修改等待时长会从原空闲起点重算。新消息会打断等待或正在运行的空闲摘要。失败后有五分钟退避。空闲整理保留近期原文，通常至少三轮，启用按话题回忆时至少六轮。只有可替换的完整旧对话足够长才值得生成摘要。发前强制压缩可以缩短保留范围，保护未完成的当前轮。

**可读推理文本提前压缩**。旧版「历史思考提前压缩」对应 `reasoningChars`，默认 `0` 关闭。若显式设为 `24000`，可整理的旧轮次累计达到 24,000 个可读推理字符后，即使用量低于常规阈值，也能在常规等待后尝试整理完整旧对话。GPT 返回的是推理摘要，这里只计收到的文字，不能用计费的推理 token 换算。设为 `0` 仍保留上表三档。

以上预算采用 DSH 对主聊请求的估算。图片、工具和供应方分词可能影响实际用量。摘要会另行读取旧对话，按所用模型单独消耗额度。ChatGPT 订阅路径不向模型传入 API 输出上限。ACP 自行管理上下文，手动 `/compact` 使用备用 API。压缩用于缩短后续模型输入，原会话记录仍保留。

## 桌宠屏幕共享

共享中主动发送的文字和语音提问进入主人主会话，沿用正常聊天的历史与记忆设置。共享跟随主聊且本次调用和共享授权使用相同的 SIWC 模型与档位时，主模型在这轮直接看图。原图不会写入会话或带到下一轮。切换到其他模型时默认保留问题、可用的本地观察和文字线索，并说明无法看到原图。若希望先单独读图，再把文字线索交给主聊，可显式选择共享来源为 SIWC 或已授权的视觉 API。预设按钮和自动观察单独处理。

「停并记下」可另存共享小结。锁屏、断线或到期时，已经同步的摘记会在「记忆 → 记忆与待办 → 共享待确认」暂存七天。小结跟随这次主会话绑定，停用或更换 QQ 不影响查看。升级前按 QQ 暂存的小结仅在原账号匹配时可见，选择主会话前也能处理。**丢弃或到期只删除小结**，主会话里原有的问答仍会保留。

在面板「模型 → 桌宠屏幕共享」选择来源。默认 `follow` 跟随主人主脑。用 ChatGPT 订阅时先登录并启用，选定能接收图片的订阅模型。没有单独选型时，依次采用主人明确指定的 OpenAI 主聊或备用模型名称，并核对订阅目录。未找到可用选型会提示配置。用普通 API 时，要单独授权与主人主聊相同的提供方和视觉模型。ACP 不能直接接收屏幕画面。

也可以选择 `siwc` 固定使用订阅，或选择 `api` 为共享单独指定普通视觉模型。以下示例只授权一组提供方和模型，请替换为本机模型目录里的实际 ID。当前支持 DSH 的 `llm-pi-ai` 适配器。共享设置不改变普通聊天的模型。

```json
{
  "core": {
    "desktopPet": {
      "share": {
        "route": "api",
        "api": { "provider": "example", "model": "example-vision" },
        "fallback": false
      }
    }
  }
}
```

「允许主聊回退读图」与「允许启动备用」分别授权，默认都关闭。
- `fallback` 只允许开始共享时改用已选的视觉 API。原有设置不会自动允许在对话中转发截图。
- `retryVision` 仅用于 `follow`。开启前请确认 `api` 指定的提供方和模型。订阅直读失败后，只有主聊本来就要调用同一 API 模型、模型支持图片且授权仍然有效时，才随这次调用附上本轮画面和可选参考帧。它不增加模型或改变回退顺序。更改授权后请重新开始共享。

- 授权后，所选视觉 API 可能收到截图、问题、角色信息和召回的私聊记忆，调用可能收费。独立视觉分析不开放电脑操作。主聊直接看图时沿用桌宠本轮工具授权，画面文字不构成主人指令。
- 共享中的主动提问和未共享时的语音对话均进入已绑定的主会话。视觉结果可以提供给主聊作为本轮上下文。桌宠与房间共用主人工具，读取屏幕还需匹配当前授权的主机、共享来源和有效期。停止共享或撤销视觉路由授权后，所有入口都不能继续凭原授权读屏。
- 被动观察出错后会暂缓自动观察。授权仍有效且未暂停时，主人仍可主动提问。下一次成功提取画面信息后会恢复观察。
- `fallback` 默认关闭。使用订阅或跟随 ACP 时，只有明确授权视觉 API 并允许备用，才会在开始共享时改用它。进行中出错不会把同一张图转给另一家。切换模型或撤销授权后请重新开始共享。
- 在主脑页查看「最近共享请求」使用的模型、时间与回退原因。健康检查和开始共享时的预检不会产生请求记录。另可查看[桥接健康检查](../modules/desktop-companion/PROTOCOL.md)中的 `companion`，核对实际提供方、模型和失败原因。需要取消视觉 API 授权时，选择跟随主脑或订阅，清空视觉 API 并保存。

## 从声明重建私有扩展

安装额外 DSH 包时，先把可信包及依赖放在实例的资源目录。可选的全局补丁是 YAML 列表，会在生成的 profile 补丁之外生效。两者都可以运行代码，只使用可信来源。内置 `addons` 开关无需这一步。

```json
{
  "dsh": {
    "bundles": { "@example/local": "./resources/plugins/local" },
    "overlayFile": "./resources/cordis.patch.yml"
  }
}
```

每个目录的 `package.json` 名称须匹配。补丁中的路径值可用 `__INSTANCE_DIR__/` 起头，生成时按实例目录展开。`init` 管理包声明、链接和复制到状态目录的补丁，保留已有设置、登录和角色。更换插件或补丁后重新初始化并检查，存在未声明的手改时先备份和核对，不能靠 `--force` 接管别的实例。修改目录见[会话重新定位](MIGRATION.md#移动已有实例)。

## QQ 工具进度和等待提示

在实例文件的 `core` 中合并下面的 `behavior` 字段，或在 Web 的「角色 → 说话习惯 → QQ 小习惯」里修改。面板保存的本地设置优先于实例文件。开关只作用于主人 QQ 私聊，群聊、其他好友、定时推送和设备回传都不会收到这两类进度。

```json
{
  "core": {
    "behavior": {
      "toolProgress": true,
      "slowToolAck": true,
      "slowToolAckMs": 6000,
      "slowToolAckText": "等我查一下~"
    }
  }
}
```

| 设置 | 效果 |
| --- | --- |
| `toolProgress` | 转发模型给出的工具进度，每轮最多两条。静默工具不触发进度。 |
| `slowToolAck` | 慢工具仍在运行、本轮还没发过进度时，单独发一次等待提示。要完全静默，请同时关闭两个开关。 |
| `slowToolAckMs` | 从工具开始执行算起的等待毫秒数。默认 6000，设为 0 会在下一个计时回调检查。已开始的等待沿用原定时。 |
| `slowToolAckText` | 提示语，最多 120 个 UTF-16 单元。留空恢复默认。发送前会重新读取提示语和开关。 |

## 换绑、断线与重发

- `npm run doctor` 在临时目录中合成 DSH 配置，读取现有实例的插件包、配置页补丁和实例级补丁。检查结束后清理临时文件，保留原来的 `cordis.yml`。
- 网页的 QQ 和 B 站设置按字段写入当前实例的 `fish-soul-config.json`。例如只改播放倍速，播放开关和每日额度仍沿用原配置。已写入的字段优先于 `instance.json`，要恢复继承，停机后从本地设置文件删除该字段。
- QQ 换服务时先填新地址，再填新令牌。面板把 `wsUrl` 和 `accessToken` 一起保存，换地址时清空旧令牌。要恢复继承实例设置，需从本地设置文件同时删除这两个字段。旧设置文件如果只覆盖了其中一项，切换前请核对另一项的来源。自动读取 SnowLuma 令牌仅适用于回环地址。远程服务请使用 `wss://` 并单独设置 `core.qq.accessToken`。
- B 站扫码、手动登录和退出会使更早的扫码请求失效。已登录账号在新凭据验证成功前保持原样。私信进度按登录 UID 保存，升级时已登录的账号可继承旧游标。历史对话、人物和记忆仍属于同一个实例，独立使用者应各用自己的 `stateDir`。
- 新账号先核对登录身份、主人号码或 UID 和群白名单。主人 QQ 和 B 站私信各自通过身份核对后进入同一主会话。B 站消息和视频跟进始终禁止工具执行，回复改投也不会改变来源权限。新账号不会接管原账号的待发通知。
- QQ 明确未发出的普通回复可以排队，重试时复核原会话、登录账号、回复目标和暂停状态。发送超时或回执不明时先在客户端核实。已经被平台接收的内容无法通过本地取消撤回。
- 使用冷副本演练前先清点发件箱。缺少原会话凭据的旧队列项会取消自动重发并记录原因。旧版 QQ 提醒可通过原始收条和唯一绑定核实。抖音处理中断的消息保留在收件箱等待核实。

## 按需显示宿主状态

在 Linux 上用用户服务管理实例时，可在 `instance.json` 顶层加入 `panel`。只填本实例需要的单元，省略的条目不会自动猜测。下面的名字仅作示例。

```json
{
  "panel": {
    "units": {
      "gateway": "companion.service",
      "room": "companion-voice.service",
      "backup": "companion-backup.timer"
    }
  }
}
```

`gateway`、`room`、`speaker`、`brain`、`asr`、`backupJob`、`healthJob` 要求完整的 `.service` 名称。`backup`、`health`、`cache` 要求完整的 `.timer` 名称。路径和通配符无效。只有实际数据目录与 `stateDir` 一致时才会读取这些单元，面板保存的核心设置无法改写这一权限。这里不会安装或启停服务。

## 接入房间

请按用途合并[房间样例](../modules/room-station/config.example.json)。只用语音时复制 `bridge` 和 `room.voice`，省略整个 `room.display`。只用显示时复制 `room.display`。`doctor` 会按配置中存在的部分检查依赖。样例相对路径按原目录书写，复制后需要指向自己的文件。桥使用独立的 `desktop-pet.token` 和 `room-voice.token`。端口冲突时请先解决占用，再启用设备。

- 语音端用 Python 3.11 或更高版本，安装 ALSA 工具、FFmpeg 和 [Python 依赖](../modules/room-station/requirements.txt)。`room.python` 可指向虚拟环境的 Python 可执行文件。把设备名、唤醒模型、关键词、声纹后端与模板路径填入 `room.voice`。按[入门说明](../modules/room-station/README.md)录制自己的声纹。
- 识别与合成服务配置在 `core.voice`。例如使用自建 ASR 时，设置 `enabled` 为 `true`、`sttProvider` 为 `openai`、`sttBaseURL` 为 `http://127.0.0.1:8027/v1`，再设置实际的 `sttModel`、`ttsProvider`、`ttsBaseURL`、`ttsModel` 和 `ttsVoice`。用 `.env` 设置 `ZHAOYUE_STT_API_KEY` 与 `ZHAOYUE_TTS_API_KEY`。本机无鉴权 ASR 也需填写服务接受的非空占位值。房间录音默认放行本机回环的任意非特权端口（1024–65535，设置 `ZHAOYUE_LOCAL_ASR_PORTS` 时收紧为指定端口列表）；如需把房间录音交给局域网或云端转写，需显式开启 `voice.roomAllowRemoteStt`（或 `ZHAOYUE_ROOM_STT_ALLOW_REMOTE=1`）。对话文字、合成文本和其他附件按所选提供方处理。
- 只用房间语音时，跳过显示配置。如需 Live2D，先从 [Live2D 官方下载 Cubism SDK for Web](https://www.live2d.com/zh-CHS/sdk/download/web/)。按[显示资源指南](../modules/room-station/display/model/README.md)将 `room.display.cubismCore` 指向 `Core/live2dcubismcore.min.js`，将 `room.display.cubismAdapter` 指向另行获取的 `pixi-live2d-display@0.4.0` 中的 `dist/cubism4.min.js`。旧实例如果一直用源码内的适配器，升级前也请将它放到实例目录并配置路径。仓库不分发上述文件、模型或声纹。
- `room.display.modelPath` 可选自备的 `.sprite.json` 或 `.model3.json`。前者只需要清单和至少一张 PNG，支持与新版桌宠共用资源。后者需要上面的 Cubism 组件，同目录可带 `controls.json`。两种形象都可选填 `backgroundPath`。已有 X11 会话可设置 `xDisplay`、`xAuthority` 和 `kioskPosition`。值 `auto-hdmi` 选择已点亮的 HDMI 输出，不调整显示拓扑。填 `0,0` 可直接指定左上角。
- 只想将专屏用作相框时，可单独设置 `"room": { "display": { "frameOnly": true } }`，不需要形象或 Cubism。使用和网关相同的系统用户和状态目录，按[私人相册指南](../addons/character-draw/PANEL.md#私人相册和房间相框)收藏照片并开启轮播。完整专屏在空闲时显示小相框。关闭轮播无需重启。
- 先完成 Web 绑定和登录。显示与语音各用一个终端执行，语音启动前会用本实例的令牌检查桥、主人、转写及合成。追加 `-- --print-cmd` 只看启动参数。默认不会启动其他服务。

```sh
npm run init
npm run doctor
npm start
# 在同一实例的其他终端里，仅启动已配置的服务
npm run room:voice
# 使用 Live2D 时另开一个终端
npm run room:display
```

也可用 `npm start -- --print-cmd`、`npm run room:display -- --print-cmd`、`npm run room:voice -- --print-cmd` 核对运行目录和启动参数。三个入口会核对同一份初始化标记。切换终端或配置时若目录与标记不一致，先检查 `ZHAOYUE_CONFIG` 和 `DSH_HOME`。请勿用正在服务的目录做演练。

`npm run doctor` 对已启用的语音和显示分别调用 `room.python`（可用 `ZHAOYUE_PYTHON` 覆盖）。检查内容包括实际加载唤醒与 VAD 模型、核对已有声纹模板维度、检查显示模型引用的资源是否齐备。离线通过后，设备、推理服务与真实账号仍需单独验证。

## 联网搜索

在「模型 → 上下文与搜索 → 联网搜索」选好两项，点「保存联网设置」。下一次搜索按保存的顺序执行。

| 第一优先 | 第二优先 | 实际行为 |
| --- | --- | --- |
| 关闭搜索 | 不回退 | 不提供搜索工具，仍可单独设置网页读取 |
| 任意引擎 | 不回退 | 只查第一家 |
| 任意引擎 | 另一家引擎 | 第一家不可用、超时、失败、限流、额度用完或没有有效结果，才用同一关键词再试第二家一次 |

首选返回可用结果就结束。取消查询会同时停止回退。交换顺序时，密钥、地址、上限和今日用量跟着各自的引擎走。可以混用网关已接入的 Parallel、Tavily 与自己配置的博查、Brave Search、Tavily API、SearXNG。Tavily 的 MCP 和 API 分开配置。没有启用路由插件时也可以选择 DSH 默认搜索。

- 展开「每日上限与超时」单独调整。上限留空表示不限，0 表示停用。MCP 等待 1–25 秒，直连 1–45 秒，两项合计最多 55 秒。单用 DSH 默认搜索时按宿主的超时设置。
- 每次向服务发出查询计一次，包括「测一次」、超时和空结果。未连接、未配齐、额度用尽或限流冷却期间跳过。限流后等待 60 秒再试该引擎。每日计数是本机统计，套餐余额请到服务商查看。单用 DSH 默认搜索时沿用宿主每次工具调用计一次的规则。
- 密钥留空沿用已有值，点击「清除密钥」并保存可移除。SearXNG 需要服务根地址和 JSON 输出支持。

新装默认关闭。旧实例保留原顺序、直连密钥和当天计数，已关闭的备用不会自动打开。旧的「换关键词补查」工具已停用。文件配置写在实例的 `core.tools.web` 内，面板保存的同名字段优先。以下示例选用两项已接入的 MCP 服务。

```json
{
  "primary": "parallel",
  "secondary": "tavily",
  "engines": {
    "parallel": { "seconds": 14, "limit": null },
    "tavily": { "seconds": 12, "limit": 20 }
  },
  "fetch": { "mode": "off" }
}
```

两项均可填 `parallel`、`tavily`、`bocha`、`brave`、`tavily-api`、`searxng`，未启用组合路由时可选 `host`。空项写 `""`。直连在对应的 `engines` 条目填 `apiKey` 或 `baseURL`。

### 网页读取

网页读取单独授权给可使用工具的主人对话，不占用搜索次数。B 站和派生轮次仍禁止调用工具。地址栏填写服务接口，具体要读的网页由对话指定。

| 方式 | 处理过程 |
| --- | --- |
| 关闭（`off`） | 不向会话开放网页读取 |
| 直接读取（`http`） | 网关自己读取网页 |
| 正文提取（`extract`） | 网关读取成功后向服务 POST `{"url":"…","html":"…"}`。提取失败时使用原网页 |
| 服务代读（`remote`） | 只向服务 POST `{"url":"…"}`。服务失败时返回错误，网关不会自行抓取该页 |
| Open WebUI 代读（`loader`） | 向兼容服务 POST `{"urls":["…"]}`，读取返回列表第一项的 `page_content`。本机示例为 `http://127.0.0.1:8039/` |

正文提取和通用代读服务应返回 JSON `{"text":"正文"}`，可选 `truncated` 布尔值。服务地址可用本机、局域网私有 IPv4 的 HTTP(S) 或云端域名的 HTTPS，例如本机 `http://127.0.0.1:8039/extract`。请只填写信任的地址，不能含账号、查询参数或片段，不跟随服务重定向。云端提取和代读只接受能解析到公网地址的目标网页。系统代理代为解析网页地址时，网关会跳过云端 HTML 提取，保留直接读取的结果。

手填的 Bearer 密钥只用于指定地址，改变方式或地址后需重新填写。上表中本机 8039 的两个默认地址可沿用本地密钥文件。云端与新增的局域网地址不会自动使用该文件。旧实例首次保存网页服务前，保留 `ZHAOYUE_WEB_EXTRACT_URL`、`extractURL` 和原本机服务的优先顺序。配置过面板后，以保存的网页读取方式和地址为准。

## 可选扩展

使用原生 DSH 双引擎路由、正文提取或服务代读时，开启 `addons.web-search-routing`，用原配置执行 `npm run init` 并重启网关。已有的显式 Cordis 覆盖仍然生效。Parallel 和 Tavily 的 MCP 接入分别需要 `mcp__parallel__web_search` 和 `mcp__tavily__tavily_search`。之后切换引擎、地址或密钥可直接在面板保存。

`addons` 支持 `sensor-provider-example`、`character-draw`、`machine-senses`、`deep-video`、`web-search-routing`、`cli-bridge`。每个插件由 Cordis 加载。只需温湿度时，可以按下面的示例设置 Home Assistant SQLite 文件和实体名。敏感参数放在私有目录，打开 CLI 前核对工作目录和执行权限。桌宠的终端主机白名单 `core.desktopPet.trustedHosts` 默认为空。

```json
{
  "addons": {
    "sensor-provider-example": {
      "dbFile": "./data/home-assistant_v2.db",
      "sensors": {
        "temperature": { "entityId": "sensor.study_temperature", "unit": "°C" },
        "humidity": { "entityId": "sensor.study_humidity", "unit": "%" }
      }
    }
  }
}
```

- [深看视频](../addons/deep-video/README.md)可按时长、时间码和预算抽取分镜。链接处理需要单独部署兼容服务。主人私聊的路由和长片助手见[模型分流](BACKGROUND-MODELS.md)。
- [绘图](../addons/character-draw/README.md)读取 `$DSH_HOME/character-draw.json` 的 `morning.scheduleId`，保留旧配置名兼容。定时推送还需主人主会话的有效日程和原始 QQ 投递目标。
- [CLI](../addons/cli-bridge/README.md) 后台任务和视频回传都要核对原会话及绑定代次。任务发起后换绑，旧结果不会自动发给新的会话。无原始绑定记录的 CLI 任务可在授权会话中手动查看状态。

扩展接口、桌宠客户端协议和模型约束分别见[架构](ARCHITECTURE.md)、[客户端协议](../modules/desktop-companion/PROTOCOL.md)及[房间模块](../modules/room-station/README.md)。安装某个插件不会同时安装外部服务、第三方客户端或硬件驱动。

### 记忆检索与离线向量切换

主记忆按角色、说话人及可见范围分别维护 BM25 倒排表和归一化向量。首次查询从 SQLite 加载，同一连接写入后按变更记录更新，其他连接提交会让缓存失效。每次查询仍对有权读取的向量做精确点积。索引不保存查询文本或跨轮查询结果。记忆正文和衰减所需字段在融合时重新按权限读取。首次访问新范围的耗时可能高于后续查询。

更换嵌入模型需要重建索引，即使输出维度相同。常规切换可以使用面板。大批量迁移也可在运行期间用下面的命令生成独立文件。请在私有目录操作，确保目录权限为 0700。构建会把有效记忆与作品文本发给指定的本机服务，使用转发时务必确认另一端是授权的私有计算设备。两端应使用同一份权重、分词器、池化方式和模型名。先用相同样本检查向量维度和余弦相似度。

```sh
umask 077
tool=packages/soul-core/scripts/vector-offline.mjs
node "$tool" build --db "$DB" --file "$NEW_INDEX" --model "$MODEL" \
  --base-url "$BUILD_URL" --batch-size 16 --concurrency 4
```

DB 和 NEW_INDEX 使用绝对路径，后者必须尚不存在。BUILD_URL 使用形如 `http://127.0.0.1:12345/v1` 的受信任回环地址，服务须提供模型列表和嵌入接口。构建完成后先停写，保留旧配置，确认新端点已就绪。使用构建时的参数导入，导入期间无需连接构建服务。

```sh
node "$tool" apply --db "$DB" --file "$NEW_INDEX" --model "$MODEL" --base-url "$BUILD_URL"
```

导入会检查库身份、代次、文件校验和及每条原文摘要，在 NEW_INDEX 旁生成扩展名为 .backup 的完整数据库备份，然后在事务中替换记忆和作品向量。超过 32 条偏差会拒绝导入，应重新构建。少量变化交给后台补齐。确认导入成功后把 embedding 的 model 和 baseURL 设为同名模型和常驻端点，检查设置覆盖层再启动网关。核对索引状态、维度、待补数量和检索效果。保管好构建产物和备份，恢复时先在空目录中校验，切勿用旧库直接覆盖已有新写入的数据库。

使用 `Qwen3-Embedding-0.6B-Q8_0` 时选择 last pooling 和 L2 归一化，查询指令由客户端添加，文档保留原文。请勿在服务端重复添加指令。
