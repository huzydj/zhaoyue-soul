# zhaoyue-soul

<a id="english-quick-start"></a>

A self-hosted AI companion that shares one conversation and long-term memory across the web, QQ, Bilibili, a Windows desktop pet, and voice chat in your room.

**简体中文** · [English](README.en.md)

> 碎碎念：本来只是想养条大肥鱼，从 Britneycode 的 [dsh-fish-soul](https://github.com/Britneycode/dsh-fish-soul) 起步，顺手搓了个自己的私设。结果越改越上头，东借鉴西缝合了一堆项目，QQ、B 站、桌宠、房间语音一路往上叠，现在她已经彻底入侵我的日常生活了。另外，这仓库的代码基本全是 AI 操劳写的，结构可能很烂，凑合看，请见谅。

[下载](#下载) · [Web 演示](#web-演示) · [安装](#搭建个人实例) · [Windows / WSL2](docs/WINDOWS-TEST.md) · [开发计划](ROADMAP.md)

zhaoyue-soul 是一个基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的自托管 AI 陪伴项目，支持 Web、QQ、B 站私信、Windows 桌宠和房间语音。

在 Web 端选一段对话作为主会话。绑定后，本人的私聊、桌宠和房间语音共用这段对话和记忆。停用某个渠道或更换账号不会切换主会话。其他人的私聊和群聊各自独立。

每个实例对应一个角色，可以编辑[示例角色卡](templates/persona.example.json)或导入自己的角色卡。多个角色请分开部署，分别设置数据目录和端口。

![Web 主会话演示](docs/images/intro.png)

## 主要功能

- **QQ 私聊**可以合并处理连续发来的文字、图片、文件和转发记录。分段回复时收到新消息，会暂停发送，把还没开始发送的段落和新消息一起交给模型处理。
- **B 站**支持私信和视频分享。配置[视频分析服务](addons/deep-video/README.md)后，可以根据分镜和字幕追问细节。B 站私信及其后续回复不能调用工具。
- **桌宠和房间语音**只在发起对话的一端播放回复。桌宠语音和屏幕共享可以分开用，房间语音每轮验证声纹。
- **工具调用**支持搜索、管理日程和调用插件。另行接入 [Open Terminal](#操作电脑) 后，可以在授权的电脑上执行命令、处理文件、操作浏览器和桌面。
- **记忆和词包**可以手动编辑，也可以从聊天中提取。每个词条可设置用法、适用场景和使用间隔。手动维护的词条优先于同名自学词条。
- **主动消息**默认关闭。定时提醒和系统故障通知可以单独设置。
- **绘图**可以接自己的 HTTP 接口、OpenAI 兼容服务或 ComfyUI 工作流。QQ 私聊支持后台绘图和批量回传。私人相册保存原图、配文和创作记录，房间专屏可轮播收藏。

[绘图设置](docs/images/drawing.png) · [手机相册](docs/images/album.png) · [版本记录](CHANGELOG.md)

## 后续计划

近期计划改进长期记忆检索，支持在桌宠 Lite 和 Soul 之间迁移角色和记忆，并统一桌宠的皮肤管理。目前两边各自保存数据，切换模式不会自动迁移。

房间感知目前只有[接口和温湿度示例](docs/SENSOR-EXTENSION.md)。后续考虑接入 Home Assistant，根据房间状态决定是否推迟主动消息。设备和判断规则由用户配置。

后续开发以个人私聊、B 站视频、桌宠和房间语音为主。好友私聊、群聊、抖音和自动浏览优先维护兼容性。详见[开发计划](ROADMAP.md)。

## 下载

在对应仓库的 Releases 里选择 `v1.0.0-alpha.2`。

| 用途 | 仓库 | 文件 |
| --- | --- | --- |
| 部署 Soul | 本仓库 | `zhaoyue-soul-1.0.0-alpha.2.zip` 或同名 `tar.gz`，内容相同 |
| Windows 桌宠 | `zhaoyue-desktop-pet` | `zhaoyue-desktop-pet-Lite-1.0.0-alpha.2-win-x64.zip`，支持离线使用、直连模型和连接 Soul |

用 `Get-FileHash 文件名` 或 `sha256sum 文件名` 对照同版的 `SHA256SUMS`。下文命令在 Soul 源码根目录执行。旧实例请先看[备份与迁移](docs/MIGRATION.md#dsh-04-升级)，DSH 0.4 调整了工作区和日程的存储格式。

<a id="先在-web-聊起来"></a>

## Web 演示

以下演示使用固定回复，无需密钥。要正常聊天，直接看[搭建个人实例](#搭建个人实例)。

安装 Node.js 24.22.3 或更新的 24.x 版本和 npm。原生 Windows 请用 PowerShell 7，把命令里的 `npm` 换成 `npm.cmd`。

```sh
npm ci
npm run demo
```

打开终端打印的链接，新建会话。发 `你好`，等回复结束后点击「绑定主会话」。依次发送 `本次暗号是蓝莓气泡` 和 `暗号是什么`，检查回复中是否有「蓝莓气泡」。按 Ctrl+C 退出并清理演示数据。登录链接仅供本人使用。

## 搭建个人实例

<a id="选一个运行环境"></a>

### 运行环境

需要 **Node.js 24.22.3 或更新的 24.x 版本**、npm 和可用的模型接口。首次安装需要联网。

- **Debian 13、Ubuntu 24.04** 按下方步骤安装，无需图形桌面。
- **Windows 11、WSL2 Ubuntu 24.04** 见 [Windows 安装指南](docs/WINDOWS-TEST.md)。原生 Windows 用 PowerShell 7 和本地 NTFS 目录。WSL2 用 Linux 版 Node，源码放在 Linux 主目录。两边不要共用 `node_modules`。

本版仍有未解决的 npm 依赖告警。请保留锁文件，先在本机使用。**终端打印的登录链接可以访问 DSH 工具，请勿转发或把管理入口开放到公网。**

<details>
<summary>依赖、安装脚本和实测范围</summary>

精简版 Linux 需要 CA 证书、`tar` 和 `gzip`，解压 ZIP 用 `unzip`。手动安装 [Node 24](https://nodejs.org/dist/latest-v24.x/) 还需要下载工具和 `xz`。数据目录需要支持硬链接，原生 Windows 另需目录联接。

`npm ci` 安装 DSH `0.4.0-rc.2` 和文档处理组件。请保留安装脚本，项目会给本地 DSH 应用[主循环补丁](scripts/dsh/README.md)，不影响全局安装。可用 `npm run loop:check` 检查。下载慢时用 `npm ci --loglevel=http` 查看进度。

以上平台均为 x64，使用 Node.js 24.24.0、npm 11.21.3 和模拟模型测试过安装、登录、绑定、续聊、记忆检索、词包编辑和重启恢复。Windows 和 WSL2 还测过桌宠连接。Windows 网关用的是有管理员权限的账户。

平台测试不含真实订阅、第三方账号和语音设备。macOS、ARM64 和其他 Node 主版本未测。Ubuntu 24.04 自带的 `setpriv` 缺少 [Antigravity 派发](addons/cli-bridge/README.md)所需的 Landlock 参数，不影响 Web 和桌宠。

</details>

### 1. 在 Linux 初始化一个新实例

先用 `node -v` 和 `npm -v` 确认版本。已有其他实例时，先检查 `ZHAOYUE_CONFIG`、`DSH_HOME`、`DSH_APP_DIR`、`DSH_BIN` 和 `DSH_PROFILE` 是否还指向旧目录。已在这个目录运行过演示，可以跳过 `npm ci`。

```sh
npm ci
umask 077
mkdir -p "$HOME/.config"
export ZHAOYUE_CONFIG="$HOME/.config/zhaoyue/instance.json"
mkdir "$HOME/.config/zhaoyue" &&
  cp templates/instance.example.json "$ZHAOYUE_CONFIG" &&
  npm run init
```

初始化后，`instance.json`、`.env` 和 `state/` 都在 `~/.config/zhaoyue/`。配置、密钥、聊天记录和个人素材应留在源码仓库外。

**每次开新终端，都要重新执行上面的 `export`。** 没指定配置路径时，启动器默认从仓库根目录读取 `.env` 和 `state/`。`DSH_HOME` 会覆盖配置里的 `stateDir`。

首次初始化中断时，保留已有文件，在原目录用相同参数重新执行 `npm run init`。初始化完成后再执行，不会恢复已删除的词条。

### 2. 配置模型并启动

在 `~/.config/zhaoyue/.env` 填写 `ZHAOYUE_API_KEY`。[默认配置](templates/instance.example.json)使用 DeepSeek 文本接口，请核对模型 ID 是否在账号的可用列表里。

换模型服务时，修改 `instance.json` 中的 `model.baseURL`、`model.id`、`model.api` 和 `model.apiKeyEnv`，再执行 `npm run init`。`apiKeyEnv` 填环境变量名，密钥放在 `.env`。

```sh
npm run doctor -- --sources --models
npm start
```

`doctor` 只检查本地配置和文件。模型能否连接，需要启动后实际发一条消息确认。

### 3. 绑定主会话

打开终端打印的登录链接，新建会话。发一条消息，等回复结束，点击标题栏的「绑定主会话」并确认。「伙伴 → 使用引导」应显示「基础就绪 2/2」。

绑定后的 Web 问答会进入短期记录，之前的问答不会补录。默认关闭长期记忆自动提取。在「伙伴 → 记忆 → 记忆与待办」可以手动添加记录，在「检索与调试」里搜索。后续启用嵌入模型时，到「向量与自动记」补建索引。

## 可选功能

默认只启用 Web。修改模型、插件或设备桥配置后，重新执行 `npm run init` 并重启实例。

Web 主会话、主人 QQ 私聊、桌宠和通过本轮声纹验证的房间语音可以调用已授权的工具。

### ChatGPT SIWC 与 Antigravity ACP

> “所以，两家都有官方文档，账号是我的，订阅是我付的，服务器也只有我能用。那我给自己养一只昭玥，原则上没问题吧？”
>
> **你的理解基本是对的，但这里我会把边界再收紧一点。** 如果你打算把上面那句话截短一点，“一只”可以删，**“给自己”这三个字我建议保留。**
>
> 至于“官方支持”，我可以很明确地写下这句话——**昭玥支持接入 ChatGPT 和 Antigravity。** 如果你准备把主语和宾语调换一下，麻烦先等两家当事人自己开口。接口有文档、你的实例今天跑通了、服务商认可你这套部署，这三个判断需要的证据并不一样。前两个都成立，我也没法替你保证第三个，更没法顺手把“以后绝不会触发风控”一并签了。
>
> “可我连账号都没借出去，发送键也是我自己按的。”
>
> 这点我完全接受。甚至可以再替你补两个有利条件——你没收钱，群友也从来没碰过你的服务器。周五下午，他把这周干的活发给你，你复制进昭玥的私聊，让她写好周报，再原样转回去。现在，**我能非常有把握地确认，是你本人亲手帮群友写了他的周报。**
>
> “那我在 QQ 群里 @ 昭玥，写我自己的周报呢？”
>
> 这个反例成立，而且值得单独说清楚。**上一条是私聊，但办的是别人的事。这一条办的是你自己的事，但走的是群聊。** Soul 对群消息统一走群聊分流。后一条限制是项目自己加的，别替 OpenAI 和 Google 各补一条“禁止在 QQ 群里写周报”。
>
> 登录和授权也一样。昭玥用你的 ChatGPT 套餐回了一句“晚安”，我能确认的是这一轮用了套餐。至于你睡着以后她还能不能继续用，得看你有没有另行授权后台任务。Antigravity 这边，能把任务交给官方 CLI 执行，也推不出你可以把它的登录凭据拿出来交给另一个程序。
>
> 最后再替你挡一句我自己很可能会追问的话——“那照你这么说，写完周报还不能发给别人看了？”
>
> **我没说。** 你给自己写周报，本来就是要交给别人看的。我前面问的是“昭玥在替谁干活”，可没问“最后谁有幸读到你的周报”。
>
> ——龙

> 喵呜，上面那条龙一口气讲了这么多大道理，听得本猫耳朵都快打结了——不过看在它说得确实在理的份上，本哈基米就顺爪帮你翻译成**猫猫也能听懂的三条铁律**吧：
>
> **第一，这是你自己的专属猫粮盆，别端去群里开自助餐。** 订阅是你自己掏小鱼干买的，昭玥也是在你自己机器上跑的，乖乖自己享用就好。要是把个人套餐包装成公用接口、或者轮换小号去薅羊毛，对面风控亮起红灯的时候，本猫可挡不住喵（摊爪）。
>
> **第二，尤其点名 Antigravity 这边——走正门，别撬锁！** 乖乖让原版 `agy acp` 自己登录、自己干活，千万别手痒去抠它的登录凭据塞给别的程序，也别把它魔改成万用中转站。官方 CLI 是用来正经干活的，不是给你当猫抓板拆着玩的（严肃脸）。
>
> **第三，后台任务和备用 API 记得看好钱包。** 你睡着以后要不要让昭玥继续用套餐、额度触发回退切到按量计费 API 会不会扣钱，都在面板里写得清清楚楚。别等月底收到账单了才来揪本猫的耳朵，本哈基米只负责提醒，不负责报销哦～
>
> 总之，遵守规则、安分自用，大家就都能开开心心养昭玥。听懂了就快去改配置吧，喵！
>
> ——哈基米

> 不过，关于她声称我讲得太多导致耳朵打结这件事，我个人保留意见。毕竟她自己也写了四百多字。（轻晃尾巴）
>
> ——龙

#### 接入与使用规则

**两种接入均严格限账号本人自用。** 昭玥由社区独立维护。OpenAI 和 Google 公开接入文档，不代表两家公司为本项目背书。

- **请求分流**　不得用个人订阅代其他用户处理请求。QQ 群消息一律按群聊处理，包括账号本人在群里 @ 昭玥的消息。群聊和其他用户的私聊请另配有权用于该场景的 API。
- **[ChatGPT SIWC](https://developers.openai.com/siwc/quickstart)**　使用套餐额度须符合账号资格并单独授权。Soul 须运行在本机或仅由你控制的服务器上。仅限在已授权的应用内，由你本人的操作或你明确授权的自动化任务触发套餐用量。[个人后台任务](docs/BACKGROUND-MODELS.md)默认不使用订阅，需另行明确开启。详见 [OpenAI 条款第 3.1 节](https://openai.com/policies/sign-in-with-chatgpt-terms/)。
- **[Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/)**　Soul 在网关所在机器上启动原版 `agy acp`，由官方 CLI 处理登录并执行任务。请勿提取凭据供其他程序使用、修改或绕过官方运行时，或将其改作其他智能体的通用模型代理。详见 [Google Antigravity 服务条款](https://antigravity.google/terms/)。
- **凭据与额度**　请勿共享、合并或转售凭据及额度，轮换账号规避限制，或将个人订阅包装成通用 API。

配置与回退规则见[主聊模型说明](docs/OWNER-BRAINS.md)。回退到按量计费的 API 可能产生费用。


### QQ、B 站和抖音

- [QQ](docs/CHANNELS.md) 需要 OneBot 11，`core.masterQqUin` 填自己的 QQ 号。
- [B 站](docs/CHANNELS.md#2-bilibili-optional)用机器人账号扫码登录，`core.bili.masterUid` 填自己的 UID，开启 `enabled` 和 `autoReply`。只收私信可以关闭 `core.bili.browse.enabled`。分析视频还需配置[摘要模型](docs/BACKGROUND-MODELS.md) `core.chatModels.biliSummary`。
- [抖音](docs/CHANNELS.md#3-douyin-optional)只在启用后加载。

只供自己使用时，建议分别打开「仅主人私聊」和「仅主人私信」。对应的配置项是 [`core.qq.ownerOnly` 和 `core.bili.ownerOnly`](docs/CHANNELS.md#owner-only-chats)，默认均为 `false`。

同时接入 QQ 和 B 站后，在主人 QQ 私聊里明确要求留评可能会**公开发布评论**。关闭自动浏览不会关闭这项功能。提交前撤回请求可以取消，提交后需到 B 站核实和删除。

### 操作电脑

Open Terminal 需要单独部署。DSH 提供 MCP 客户端，Soul 根据消息来源、工具和目标主机检查权限。安装桌宠不会自动开启电脑控制。

在 DSH 的 MCP 配置里添加服务，服务名填 `openterminal`。再到 Soul 的「可选接入 → 桌面桌宠 → 可信主机列表」填写允许操作的主机编号并保存。新实例默认不授权任何主机。

Soul 只开放 [8 个 Open Terminal 方法](packages/soul-core/lib/device-policy.js)。每次调用都要指定已授权的主机。桌面截图还要求该主机正在共享屏幕。停止共享不会撤销命令执行和文件操作权限。要禁用 Open Terminal，清空可信主机列表并保存。

### 桌宠和房间设备

执行 `npm run init -- --with-bridge` 开启[设备桥](modules/desktop-companion/README.md)。如果之前设置了 `bridge.enabled: false`，先改为 `true`。桌宠和房间语音分别使用独立令牌。

- 桌宠自带月牙猫。先绑定主会话，再按桌宠仓库的 `docs/CONNECTION.md` 连接。见 [Windows 和 WSL2 连接测试](docs/WINDOWS-TEST.md#desktop-test)。[屏幕共享](docs/INSTANCE.md#桌宠屏幕共享)需要单独授权，备用模型默认收不到截图。
- 桌宠当前源码支持 Lite 和 Soul 共用本机 MiniCPM-V 4.7 1B 组件，两种模式分别启用。`alpha.2` 免安装包仅 Lite 支持此组件。
- [房间语音](docs/INSTANCE.md#接入房间)需要 Python 3.11 或更高版本、麦克风、扬声器、唤醒模型、声纹和[语音服务](docs/LOCAL-SPEECH.md)。录音默认在本机转写，聊天内容、附件和合成文本可能发往所选服务。
- [房间专屏](modules/room-station/display/model/README.md)支持 PNG、Live2D 和相框。Live2D 需自备模型、适配器和 [Cubism Core](https://www.live2d.com/zh-CHS/sdk/download/web/)。

语音和专屏分别用 `npm run room:voice`、`npm run room:display` 启动。每个终端都要设置同一个 `ZHAOYUE_CONFIG`。

### 面板设置

- [角色卡](docs/INSTANCE.md)和[词包](docs/QUIRKS.md)在首次初始化时导入，之后在面板里编辑。
- 启用[绘图插件](addons/character-draw/README.md)后，在「角色 → 绘图设置」中[导入工作流](addons/character-draw/PANEL.md)、预览提示词和调整后处理。预览不会请求绘图接口。相册可按日期、服装、场景和引擎筛选。
- [主聊模型](docs/OWNER-BRAINS.md)和[后台任务模型](docs/BACKGROUND-MODELS.md)分别配置。面板里可以查看回退顺序和最近实际使用的模型。订阅回退到普通 API 可能产生费用。「运行总览 → 系统通知」记录故障和恢复时间，也可以通过 QQ 私聊接收通知。

## 其他文档

- [架构和工具权限](docs/ARCHITECTURE.md) · [客户端协议](modules/desktop-companion/PROTOCOL.md) · [提示词缓存](docs/CACHE-PREFIX-GUIDE.md) · [进阶配置](templates/background.example.json)
- [部署示例](templates/deploy/README.md) · [备份与恢复](docs/RECOVERY.md) · [时区与日界](docs/TIME.md) · [安装与升级验收](docs/INSTANCE-ACCEPTANCE.md)
- [贡献指南](CONTRIBUTING.md) · [安全说明](SECURITY.md)

## 来源与许可

项目基于 DeepSeek Harness，从 Britneycode 的 [dsh-fish-soul](https://github.com/Britneycode/dsh-fish-soul) 演进而来。其他集成和参考项目见 [NOTICE](NOTICE)。

主体源码采用 [MIT](LICENSE)。[深看视频插件](addons/deep-video/)和[共享视频解码器](packages/shared/video.mjs)保留 [Apache-2.0](LICENSE-APACHE-2.0)。本仓库不含美术素材、Live2D 模型、Cubism Core 或含 Cubism Web Framework 的适配器。详见[素材声明](LICENSE-ASSETS-NC)。
