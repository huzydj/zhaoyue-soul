# zhaoyue-soul

**一位 AI 伙伴，一段能换设备继续的对话。** 你可以在 B 站私信里分享视频，回到房间后用语音追问片尾的细节。也可以和桌宠商量周末去哪玩，打开 Web 接着列出门清单。

zhaoyue-soul 是基于 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的自托管项目。仓库附带[示例角色“小汐”](templates/persona.example.json)。你可以换上自己的人格卡，教它新的说法，决定它何时主动找你。一套实例里，主人在不同入口共用同一段对话和记忆。

[免密钥试聊](#先在-web-聊起来) · [搭建个人实例](#搭建个人实例) · [Windows 与 WSL2](docs/WINDOWS-TEST.md) · [首版说明](CHANGELOG.md) · [路线图](ROADMAP.md) · [架构与源码](docs/ARCHITECTURE.md)

A self-hosted AI companion with one shared conversation across Web, QQ, Bilibili, desktop and room voice. Start with the [Web quick start](#english-quick-start). Messaging accounts and companion hardware are optional.

**运行要求**　使用 Node.js 24.22.3 或更新的 24.x 版本和 npm。锁文件安装 DSH `0.4.0-rc.2`。已有实例请先读[跨版本升级和回退](docs/MIGRATION.md#dsh-04-升级)，工作区和日程会迁移存储格式。

## 下载与预览

在 Releases 选择 **v1.0.0-alpha.2** 的源码包。Windows 推荐 `zhaoyue-soul-1.0.0-alpha.2.zip`，Linux 和 WSL2 可选 `zhaoyue-soul-1.0.0-alpha.2.tar.gz`。两个包内容相同。用 `Get-FileHash 文件名` 或 `sha256sum 文件名` 对照同版的 `SHA256SUMS`，再解压进入 `zhaoyue-soul`。首次安装需要联网。安装依赖的体积大于源码，请在可写的本地目录操作。

只想先养一只桌宠，可以单独下载配套仓 **zhaoyue-desktop-pet** 的 Windows x64 Lite 包。月牙猫能离线运行，Lite 对话需自备兼容接口。要延续 Web 中的对话，请按[桌宠连接指南](docs/WINDOWS-TEST.md#desktop-test)切换到完整版。两种模式的本地历史独立。

![本地演示中，绑定主会话后找回上文的暗号](docs/images/intro.png)

[查看绘图设置](docs/images/drawing.png) · [手机相册示意](docs/images/album.png)　截图使用临时实例和演示数据，试聊不会自动启用绘图或生成图片。

## 下载后能做什么

| 场景 | 仓库提供 | 你需要准备 |
| --- | --- | --- |
| Web 私聊 | 角色卡、主会话、记忆检索和设置面板 | 试用演示无需密钥。自由对话需要可用的模型接口和凭据 |
| QQ 与 B 站 | QQ 私聊、B 站私信、分享视频的预览与讨论 | QQ 需要 OneBot 11 服务，B 站需要扫码登录。分镜和字幕分析另需视频服务 |
| 桌宠 | 对话和语音接口，另支持屏幕陪看 | Windows 客户端 `zhaoyue-desktop-pet` 单独提供源码，也可按[客户端协议](modules/desktop-companion/PROTOCOL.md)自行接入。屏幕陪看需要[单独授权](docs/INSTANCE.md#桌宠屏幕共享) |
| 绘图与相册 | 场景绘图、四格表情、私人相册和收藏轮播 | 按需启用[绘图插件](addons/character-draw/README.md)，可接自己的 HTTP 接口、OpenAI 兼容服务或 ComfyUI |
| 房间语音与专屏 | 唤醒、说话人验证、播报，可选 PNG 形象、Live2D 或纯相框 | 语音需要麦克风、扬声器、唤醒模型、声纹和语音服务。[专屏](modules/room-station/display/model/README.md)可从一张 PNG 开始 |

一个实例对应一位 AI 伙伴。想让多个角色分别保有自己的关系、记忆和说话习惯，可以运行多个独立实例或容器，每个实例使用自己的数据目录和端口。

主要入口是主人私聊、B 站视频分享、桌宠和房间语音。项目也保留了来自 [dsh-fish-soul](https://github.com/Britneycode/dsh-fish-soul) 的好友私聊、群聊、自动浏览和抖音等可选功能。**持续的房间感知尚未接入**。已有[传感器扩展示例](docs/SENSOR-EXTENSION.md)可按需读取温湿度。

## 先在 Web 聊起来

### 不填密钥，先试三句话

准备 **Node.js 24（至少 24.22.3）** 和 npm。下载源码，解压后在含有 `package.json` 的目录里执行。原生 Windows 请用 PowerShell 7，把 `npm` 换成 `npm.cmd`。首次安装需能访问 npm 注册表。

```sh
npm ci
npm run demo
```

安装时会校验并更新**本项目内**的 DSH 主循环，供单次选模、发送前整理消息和清退作废回复使用。请保留 npm 安装脚本。可运行 `npm run loop:check` 验证结果。全局 DSH 不受影响。详见[补丁与回退说明](scripts/dsh/README.md)。

在本机浏览器打开终端打印的链接。如出现「继续」请点击，重启常驻实例后可从列表选回原会话。这个链接能访问本机的 DSH 工具，请勿转发。

| 在新会话里依次发送 | 你会看到 |
| --- | --- |
| 你好 | 收到本地演示提示。等回复结束，点标题栏的「绑定主会话」并确认 |
| 本次暗号是蓝莓气泡 | 收到暗号 |
| 暗号是什么 | 历史中有蓝莓气泡 |

这里实际运行 DSH、对话界面和会话绑定。回答来自本机固定应答器，只用于体验上述步骤，无法自由对话。按 **Ctrl+C** 退出，正常退出会清理临时实例。每次演示都从头开始。

## 搭建个人实例

准备可用的模型服务和凭据。下方使用[示例角色“小汐”](templates/persona.example.json)创建独立实例。请将个人配置、密钥、聊天数据、设备素材和私有插件保存在源码仓库外。无需原作者的实例或上游源码目录。

### 选一个运行环境

下表列出本版核心流程的实测范围，包含安装时自动应用项目内的 DSH 主循环补丁。

| 平台（x64） | Web 主流程 | 环境要求和范围 |
| --- | --- | --- |
| Debian 13 | 通过 | 干净容器使用 tar.gz 和独立普通用户，无需图形桌面 |
| Ubuntu 24.04 | 通过 | 干净容器使用 ZIP，需 `unzip`。可选的 Antigravity 派发受系统工具版本限制 |
| Windows 11 原生 | 通过 | ZIP、PowerShell 7 和 `npm.cmd`。在有管理员权限的测试账户中运行，未覆盖受管控的普通账户。配置与数据请放在支持硬链接和目录联接的本地 NTFS 卷，自行核对访问权限 |
| WSL2 Ubuntu 24.04 | 通过 | 在 Linux 主目录解压 tar.gz，使用 Linux 版 Node。已从 Windows 浏览器和 .NET 桌宠客户端验证本机回环访问 |

以上测试使用 Node.js 24.24.0、npm 11.21.3 和独立实例。Web 主流程包括安装、初始化、自检、启动、浏览器登录、首聊、主会话绑定、续聊、记忆检索、词包编辑和重启恢复。平台测试使用固定应答的模拟模型，无法验证真实模型质量、订阅或第三方登录。语音设备、声纹和图形显示需另测。Windows 原生与 WSL2 均已用 .NET 客户端验证表情、文字流和重启后恢复投递回执。macOS、ARM64 和其他 Node 主版本尚未验证。

安装时 npm 可能报告依赖告警或跳过部分依赖的安装脚本。请保留锁文件并核对 `npm run loop:check`。本版仍有未解决的依赖告警，建议先在本机试用，勿将管理入口直接放到公网。

首次安装需下载 DSH 和对应平台的文档处理组件。若安装长时间停在下载阶段，可用 `npm ci --loglevel=http` 查看进度。请勿在 Windows 与 WSL2 间复制 `node_modules`。可选的 [Antigravity 派发](addons/cli-bridge/README.md) 需要 Linux Landlock 和支持它的 `setpriv`。Ubuntu 24.04 自带版本缺少对应参数，派发会停止，Web 和桌宠可单独使用。

Windows 用户请按[原生 PowerShell 与 WSL2 指南](docs/WINDOWS-TEST.md)操作。桌宠客户端在 Windows 上运行，可连接原生网关或通过本机回环访问 WSL2 网关。原生设备桥另需系统自带的 Windows PowerShell 和同一用户的 DPAPI，Linux 与 WSL2 使用 Linux 文件系统中的 `0600` 令牌。详见[桌宠选测](docs/WINDOWS-TEST.md#desktop-test)。

### 1. 在 Linux 初始化一个新实例

下载并解压源码，或克隆仓库。先运行 `node -v` 和 `npm -v`，确认 Node 为 24.22.3 或更新的 24.x 版本。安装需能通过 HTTPS 访问 npm。精简系统请准备 CA 证书，以及 `tar` 和 `gzip` 或 `unzip`。配置和数据目录需支持文件硬链接。若手动安装 [Node 24 官方压缩包](https://nodejs.org/dist/latest-v24.x/)，还需下载工具和 `xz`。只有房间服务、开发测试或依赖需要从源码编译时，才需另行准备对应工具。

从源码根目录执行。如果已经在这一目录安装过演示依赖，可以跳过 `npm ci`。请先检查当前终端的 `ZHAOYUE_CONFIG`、`DSH_HOME`、`DSH_APP_DIR`、`DSH_BIN` 和 `DSH_PROFILE` 有没有指向其他实例。以下命令只在新建目录成功后复制模板。若目录已存在，请另选目录或参阅[迁移指南](docs/MIGRATION.md)。每步成功后再继续。

```sh
npm ci
umask 077
mkdir -p "$HOME/.config"
export ZHAOYUE_CONFIG="$HOME/.config/zhaoyue/instance.json"
mkdir "$HOME/.config/zhaoyue" &&
  cp templates/instance.example.json "$ZHAOYUE_CONFIG" &&
  npm run init
```

安装时请留意 npm 的依赖和安装脚本提示。测试期间保持本机监听，避免直接使用 `npm audit fix --force` 改写锁文件。

初始化会在配置旁创建 `.env` 和默认数据目录 `state/`。**每个新终端都要重新执行上面的 `export`**。省略配置路径时，启动器默认使用仓库根目录的 `.env` 和 `state/`，不会自动查找你的 `instance.json`。`DSH_HOME` 优先于 `stateDir`。迁移旧数据请先读[迁移指南](docs/MIGRATION.md)。

首次初始化意外中断时，保留原配置、角色卡和初始词包，在原目录用相同参数重新运行 `npm run init` 即可续装。若提示内容变动，请先核对文件。初始化完成后，再次执行不会补回你主动删除的词条。

### 2. 配好模型并启动

在 `~/.config/zhaoyue/.env` 填写 `ZHAOYUE_API_KEY`。[最小模板](templates/instance.example.json)使用 DeepSeek 的 OpenAI 兼容文本接口。请核对账号可用的模型 ID。更换服务时，按提供方修改 `model.baseURL`、`model.id`、`model.api` 和 `model.apiKeyEnv`，再执行 `npm run init`。`apiKeyEnv` 填环境变量名，密钥留在私有环境中。

```sh
npm run doctor -- --sources --models
npm start
```

`doctor` 离线检查配置与文件。第一条成功的回复可以验证模型连接。DSH 打印的登录链接可以访问宿主工具，请仅在可信环境打开，勿转发或直接暴露到公网。

### 3. 绑定主会话

打开终端中的登录链接，新建会话并发一句“你好”。等回复结束，点击标题栏的 **绑定主会话** 并确认。看到 **已绑定主会话** 后，可以试着说“请记住我喜欢无糖茶”。

这条真实的 DSH 对话就是主会话。接入、停用或更换聊天平台账号，主会话仍保留原历史。以后只在确实想改用另一段历史时换绑。绑定后的有效 Web 问答会进入主人短期记录，之前的问答不会补录。最小模板默认关闭长期记忆的自动提取。

想验证长期记忆，可以先在「伙伴 → 记忆 → 记忆与待办」给主人手动记一条虚构偏好，在「检索与调试」用其中的关键词查询。后来才启用嵌入模型时，请在「向量与自动记」测试连接、保存设置，并按界面提示补齐缺项或构建索引。旧记忆的向量覆盖率可在这里查看。

打开左侧 **伙伴 → 使用引导**，确认“配置主聊模型”和“绑定主会话”都已完成。看见「基础就绪 2/2」就可以继续使用 Web，其他项按需开启。

主人 Web、QQ 私聊、桌宠和本轮通过声纹验证的房间语音可以使用实例已授权的工具。B 站主人私信能接着同一段对话聊、回忆往事、讨论视频，**该私信和视频后续回复都不能调用工具**。其他用户的私聊和群聊各用独立会话。具体流程见[消息流与权限](docs/ARCHITECTURE.md)。

<a id="english-quick-start"></a>

<details>
<summary>English quick start</summary>

Leave npm install scripts enabled. The installer verifies and patches the local DSH agent loop. Check it with `npm run loop:check`.

With Node.js 24.22.3 or a later 24.x release, run `npm ci` and `npm run demo` in the source directory for a disposable local demo. Open the printed URL, click **继续**, send `你好`, bind the chat, then send `本次暗号是蓝莓气泡` and ask `暗号是什么`. Press Ctrl+C to exit. The demo uses scripted replies and needs no API key.

For a persistent instance on native Windows or WSL2, see the [Windows walkthrough](docs/WINDOWS-TEST.md). On Linux, run the shell blocks in steps 1 and 2 from the repository root. Between them, set `ZHAOYUE_API_KEY` in `~/.config/zhaoyue/.env` and verify the model ID in `instance.json`. Run `npm run init` again after changing the model. Keep `ZHAOYUE_CONFIG` set in every terminal and check for an existing `DSH_HOME` override. Keep the login URL private. Open it, send a message, wait for the reply, then click **绑定主会话** and confirm. Verified Web exchanges enter the owner's short-term stream from the next turn.

</details>

## 按需接入

默认模板关闭外部消息渠道、桌宠与房间桥、主动搭话和可选插件。修改模型、插件或桥配置后，重新执行 `npm run init` 并重启实例。

- **角色与表达**　按[实例指南](docs/INSTANCE.md)导入自己的角色卡，或直接编辑实例中的示例角色。在[词包与表达](docs/QUIRKS.md)里可以查看、纠正或接管自学词条。
- **模型与告警**　[主聊模型](docs/OWNER-BRAINS.md)和[后台任务模型](docs/BACKGROUND-MODELS.md)分别配置。「配置与回退顺序」列出预期路径以及每个入口最近一次实际请求，后台任务有单独的回执。订阅回退到普通 API 可能产生费用。打开「运行总览 → 系统通知」查看首次故障、恢复和投递状态。启用 QQ 并填写主人号码后可接收私聊告警。
- **QQ 私聊**　按[渠道指南](docs/CHANNELS.md)配置 OneBot 和 `core.masterQqUin`。只想服务主人时，打开「仅主人私聊」或设 `core.qq.ownerOnly: true`。这会排除其他好友和所有群聊。
- **B 站私信**　用伙伴账号登录，将主人的 UID 填到 `core.bili.masterUid`，开启 `enabled` 与 `autoReply`。打开「仅主人私信」或设 `core.bili.ownerOnly: true`，可排除互关和白名单里的其他人。只收私信时可关闭 `core.bili.browse.enabled`。两个平台的 [`ownerOnly`](docs/CHANNELS.md#owner-only-chats) 分别设置，默认均为 `false`。
- **抖音**　[可选渠道](docs/CHANNELS.md#3-douyin-optional)随项目安装，默认关闭。启用后才加载专用浏览器、私信和浏览服务。
- **视频与评论**　分镜和字幕分析要启用[深看视频](addons/deep-video/README.md)并接入兼容的视频服务。请同时核对[独立摘要回传模型](docs/BACKGROUND-MODELS.md) `core.chatModels.biliSummary` 和对应凭据。同时接入 QQ 和 B 站时，主人在 QQ 私聊中明确要求留评可能触发公开发布，这条路径独立于自动浏览。网关在提交前收到撤回会取消该次留评。请求发出后，请到 B 站核实并按需删除。
- **绘图与表情**　[启用绘图插件](addons/character-draw/README.md)后，在「角色 → 绘图设置」里接入服务、[导入工作流](addons/character-draw/PANEL.md)、预览提示词和调整后处理。预览不访问绘图服务。主人 QQ 私聊的日常图可在后台绘制，同轮按顺序看图配文、合并回传。插件默认关闭。
- **私人相册**　在「角色 → 私人相册」按日期、服装、场景和引擎找图，查看配文与创作背景，收藏或下载原图。手机使用原有的已登录面板。房间相框默认关闭，开启后只轮播收藏。请将生成目录、画史、密钥和相册保留在实例中。
- **桌宠与房间**　最小模板可用 `npm run init -- --with-bridge` 开桥。若已显式关闭 `bridge.enabled`，先改为 `true`。按[桥接指南](modules/desktop-companion/README.md)分别配置两个客户端的令牌。先在 Web 首聊并绑定主会话，再按 Windows 桌宠独立源码包里的 README 和 `docs/CONNECTION.md` 连接。默认星球无需下载美术或 Cubism。只有选用 Live2D 时才需要按 `docs/LIVE2D.md` 自备模型和运行库。桌宠可在聊天框单独使用语音，查看屏幕需要开启共享。

房间端另需 Python 3.11 及以上版本。参考[房间配置](docs/INSTANCE.md#接入房间)和[语音服务](docs/LOCAL-SPEECH.md)准备设备并录入声纹。桌宠与专屏可共用[一份 PNG 形象清单](modules/room-station/display/model/README.md)，无需 Cubism。只有选用 Live2D 才需要从 [Live2D 官方下载 Web SDK](https://www.live2d.com/zh-CHS/sdk/download/web/)并准备 Core 和适配器。配置完成后，可在使用同一 `ZHAOYUE_CONFIG` 的独立终端分别运行 `npm run room:voice` 和 `npm run room:display`。房间录音默认在本机转写，聊天内容、附件和合成文本可能发往所选服务。

## 使用与开发资料

- [部署示例](templates/deploy/README.md) · [备份与恢复](docs/RECOVERY.md) · [时区与日界](docs/TIME.md)
- [系统架构、数据流与代码入口](docs/ARCHITECTURE.md) · [进阶配置示例](templates/background.example.json) · [提示词缓存](docs/CACHE-PREFIX-GUIDE.md)
- [首版范围与已知限制](CHANGELOG.md) · [后续计划](ROADMAP.md) · [独立安装与升级验收](docs/INSTANCE-ACCEPTANCE.md)
- [贡献与测试](CONTRIBUTING.md) · [安全说明](SECURITY.md)

## 来源与许可

本项目基于 DeepSeek Harness，从 Britneycode 的 [dsh-fish-soul](https://github.com/Britneycode/dsh-fish-soul) 演进而来。其他集成、参考项目及其许可见 [NOTICE](NOTICE)。

项目主体源码采用 [MIT](LICENSE)。[深看视频插件](addons/deep-video/)和[共享视频解码器](packages/shared/video.mjs)保留 [Apache-2.0](LICENSE-APACHE-2.0)。本源码包不含美术素材、Live2D 模型、Cubism Core 或含 Cubism Web Framework 的适配器。[素材声明](LICENSE-ASSETS-NC)仅说明源码与美术的范围。
