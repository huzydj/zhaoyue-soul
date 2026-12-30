# 按任务选模型，配置深看视频

普通 Web 实例只要一个 API。想分配后台任务或接入视频服务时，先看[完整配置样例](../templates/background.example.json)。新实例可将样例复制到独立的私有目录，改名为 `instance.json`。已有实例只合并所需字段，保留自己的路径、角色、账号和设备设置。

```sh
export ZHAOYUE_CONFIG="$HOME/.config/zhaoyue/instance.json"
npm run init
npm run doctor -- --models
```

样例使用 `DEEPSEEK_API_KEY`，在实例旁的私有 `.env` 填写。默认 Web 样例使用 `ZHAOYUE_API_KEY`。在 JSON 里只写变量名。分流样例加载订阅插件和视频插件，主人后台授权、外部聊天渠道、自动提炼和主动发言默认关闭。检查命令列出各任务的配置，不访问模型、订阅、QQ 或视频服务。实际可用性取决于登录、额度、权限、模型目录和输入来源。

## 先选会话，再选后台

- **主聊**在「模型 → 主聊模型」选择，或配置 `core.ownerBrain.route` 的 `api`、`siwc`、`acp`。桌宠和房间可用 `desktopEffort`、`roomEffort` 单独指定思考档位。详见[主人主脑](OWNER-BRAINS.md)。
- **普通聊天**用 `core.chatModels`。单聊设置 `overrides` 优先。QQ 其他私聊先看 `guest`，再看 `private`。主人私聊使用 `private`，群聊使用 `group`。QQ 其他私聊和群聊未选可用模型时用 DeepSeek Flash 高档。个人订阅不向其他用户开放。已核实的 B 站视频摘要回传单独用 `biliSummary`，默认也是 Flash 高档，不改变下一轮人类私信的选择。
- **个人后台**需同时加载顶层 `siwc: true`、在面板单独登录并启用订阅、开启 `core.ownerBrain.backgroundSiwc: true`。主聊选择与这个开关独立。打开「模型 → 功能模型 → 后台任务分流」，可看当前生效值、修改单个功能或任务、重置当前层。有效的本地订阅目录可以预览具体选型。文本和看图的选择有差异时分别展示。预览不会发起登录、刷新目录或试用模型。开关不代替登录，也不启动定时任务、发动态或自动回复。
- **来源**由业务模块在调用时核实。绑定已变更、群聊、其他好友、第三方回复、批量导入、历史来源不明或混合了其他人的材料均拿不到个人订阅授权。浏览与发动态只对自走流程开放这条路径。手动触发、回复评论等走普通 API。已停用模型的任务不会调用模型。

重新绑定同一个 Web 会话也会生成新的绑定记录。旧流水保留在本地，缺少当前绑定证明的材料只能按普通 API 规则处理。本人任务开始后若撤销授权、切换账号或更改相关规则，本次结果会被丢弃，也不会继续投给备用模型。订阅离线、限流等运行故障则按 `fallback` 处理。

在「后台任务分流」点「刷新记录」查看实际结果。每项任务按稳定的任务 ID 单独记录，包含请求时间、选中的模型和档位、是否回退及结果。订阅不可用时，记录会标明最终发给任务 API 还是宿主默认 API。仅做预检或没有发出请求时，保留原记录。每项只在本机保存最近一次已结束的请求，重启后仍可查看。请求正文、回复、图片和原始错误都不会写入该记录。

订阅健康栏汇总所有来源。例如 Web 使用 Astra 后，心情判断使用 Sol，健康栏会显示「后台 · 判断心情」。主聊配置与 Web 的单独记录仍保留原选型。

## 只改自己关心的任务

下面是可合并进实例 JSON 的一段配置。周记换模型，日记保留原设定。导入图片单独选择多模态 API。所有未覆盖的任务保留预设。

```json
{
  "core": {
    "backgroundModels": {
      "defaults": { "hostFallback": false },
      "features": {
        "diary": { "model": "astra", "reasoningEffort": "medium", "cache": true }
      },
      "tasks": {
        "weekly": { "model": "sol", "reasoningEffort": "low", "cache": false },
        "importVision": {
          "route": "api",
          "api": { "provider": "deepseek-official", "model": "deepseek-flash" }
        }
      }
    }
  }
}
```

每个字段从左到右覆盖。内置预设 → `core.backgroundModels.defaults` → 旧的 `core.models[功能]` 所选普通 API → `core.backgroundModels.features[功能]` → `core.backgroundModels.tasks[任务]`。用 `null` 清除当前层的覆盖。更换 `api` 时整项指定，避免继承上一个供应商的档位。面板把改动写入 `stateDir/fish-soul-config.json`，同一层的面板值优先于实例文件。配置文件和面板的通用规则见[实例指南](INSTANCE.md)。

| 字段 | 值和含义 |
| --- | --- |
| `route` | `siwc` 让符合条件的本人任务优先使用订阅，`api` 强制普通 API，`off` 停用本任务的模型调用。模型开关不控制消息收发、抽帧和外部服务。 |
| `model` | 订阅模型可写 `astra`、`sol`、`preferred` 或登录后目录中的准确 ID。前两项在对应系列内选择，`preferred` 只使用已保存的订阅偏好。未设置偏好时按任务的 `fallback` 处理，若允许普通 API，可能产生费用。 |
| `reasoningEffort` | 订阅思考档位。可选 `default`、`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。明确指定的档位必须得到该模型支持。 |
| `cache` | 允许复用静态前缀。每次后台订阅调用独立走 HTTP。开启时按功能、任务、实际模型和档位隔离会话标识和缓存键。关闭时不复用标识。后台不继承主聊历史或持久连接。能否命中由服务决定。 |
| `timeoutMs` | 后台订阅等待时间，默认 120000 毫秒，长片助手默认 180000。 |
| `fallback` | 已授权的本人任务遇到订阅未就绪、冷却、限流或无有效答复时，`api` 允许普通 API 回退，`none` 停止本次推理。取消、换绑或授权失效时丢弃旧调用。后台开关关闭时常规任务直接用普通 API。长片助手另有保护，见下文。 |
| `api` | 普通 API 的 `provider`、`model` 和可选 `reasoningEffort`。沿用功能已有默认值或 DSH 默认模型时可省略。订阅插件不能填成普通 API。 |
| `hostFallback` | 已选普通 API 不可用时是否允许尝试宿主默认模型。更换提供方会将材料交给另一服务，可能额外计费。要求保留全部图片的调用不再换供应商重试。 |
| `maxTokens`、`retryTokens` | `maxTokens` 支持 `auto`、固定正整数或 `uncapped`。自动模式从任务原额度开始，`retryTokens` 为第二档正整数，默认 8000。固定额度不自动放大。 |

自动模式遇到明确截断会丢弃半截内容。达到第二档仍截断时，最后再试一次省略请求级 `maxTokens`。空答不会单独触发省略上限。成功后按提供方、模型和任务记入 `llm.roomy` 或 `llm.uncapped`，重启后仍生效。宿主、模型和服务端仍可设自己的上限。可在主模型配置里用 `model.maxTokens: null` 移除模板的提供方默认值。订阅请求不使用这组普通 API 的额度重试。

## 任务对照

下表列出内置选择。订阅一列只适用于已授权、来源合格的输入。所有 ID 区分大小写。

| 功能 ID | 任务 ID | 预设选择 |
| --- | --- | --- |
| `extract` | `extract` 对话提炼、`reflection` 自我反思 | Astra 低，复用前缀 |
| `dream` | `dream` 整理个人记忆 | Astra 中，复用前缀 |
| `dream` | `importDream` 整理导入内容 | 仅普通 API |
| `slang` | `slang` 学习本人 QQ 私聊说法 | Astra 中，复用前缀 |
| `diary` | `diary` 日记、`weekly` 周记 | Astra 中，复用前缀 |
| `schedule`、`mood` | `schedule` 日程、`mood` 心情 | Sol 低，独立请求 |
| `browse` | `biliPick` 选片、`biliSearch` 搜索、`biliWatch` 观看、`biliComment` 主动留评、`douyinFrame` 分镜、`douyinWatch` 观看 | 自走用 Sol 低，独立请求 |
| `browse` | `biliFrame` 聊天分享分镜、`biliCommentReply` 回复视频评论 | 仅普通 API |
| `videoWatch` | `videoWatch` 主人 QQ 长片笔记 | Sol 中，独立请求，默认不回退付费 API |
| `social` | `biliPost`、`douyinPost` 主动发动态 | 自走用 Sol 低，独立请求 |
| `social` | `biliReply`、`douyinReply` 回复评论，`douyinCaption` 图文配色、`douyinMusic` 配乐选择 | 仅普通 API |
| `import` | `importText` 文字、`importVision` 识图、`importHistory` 历史整理 | 仅普通 API |
| `other` | 未登记的调用 | 普通 API |

## 多个普通 API

普通 API 的提供方、型号与思考档位按选择一起保存。配置检查会核对会话、备用、旧功能和后台任务里声明的模型。DSH 内置目录需在实际运行后确认。后台只使用配置选中的模型或规则允许的宿主默认模型。提供方的注册顺序不参与选择。导入图片用 `importVision`，需要识图时请明确选择支持图片的模型。严格识图请求失败时不会换到另一家重试。

同一个主提供方的其他型号放在 `model.extraModels` 数组中。其他提供方使用顶层 `providers`。下面的 URL 和模型 ID 是占位值。将它们替换成自己的服务，配置 `VISION_API_KEY` 后在任务的 `api` 中选择 `vision` 和 `vision-model`。

```json
{
  "providers": {
    "vision": {
      "displayName": "图片识别",
      "api": "openai-completions",
      "baseURL": "https://example.invalid/v1",
      "apiKeyEnv": "VISION_API_KEY",
      "models": [
        { "id": "vision-model", "input": ["text", "image"], "contextWindow": 65536 }
      ]
    }
  }
}
```

可用协议为 `openai-completions`、`openai-responses`、`anthropic-messages`。DSH 内置 `deepseek-official` 和 `deepseek-account`，直接选用，无需重复注册。更改提供方、模型目录或插件参数后重新运行 `npm run init`、`npm run doctor -- --models` 并重启自己的实例。更换模型前先确认你愿意把该任务的文字、转写、图片及上下文发送给它。

## 主人 QQ 私聊的深看视频

在实例 JSON 顶层加入 `"addons": { "deep-video": { "mode": "auto" } }`，已有其他插件时只加 `deep-video` 这一项。链接需要兼容的外部 storyboard 服务，默认读取 `ZHAOYUE_VIDEO_SUMMARIZER_URL`，未设置时使用 `http://127.0.0.1:8016`。插件专用地址可写 `addons.deep-video.base`。项目不安装这个服务。只在自己信任的服务上处理链接和台词，并核对该服务的下载、摘要模型与费用设置。

| 模式 | 已确认的主人 QQ 视频链接 |
| --- | --- |
| `auto` | 默认。开启本人后台订阅授权时直看，关闭时使用服务摘要。已开授权但当前离线时保留直看，长片按助手回退策略处理。 |
| `service` | 视频服务生成摘要。按问题和时间码附图。该服务可独立计费。 |
| `direct` | 请求 `mode=storyboard`、`purpose=fish-deep` 取得分镜和台词，跳过兼容服务的摘要步骤。单独强制直看不会授予订阅或付费助手权限。 |

**短片**交给主聊看抽样图和原始材料，优先回应问题中的时间位置。**长片**交给独立的 `videoWatch` 助手写笔记。主聊收到笔记和少量关键图。默认助手不可用时退回抽样图和台词，主聊本身仍按主聊路线回复。需要付费看长片时，可在 `core.backgroundModels.tasks.videoWatch` 显式设置 `route: "api"` 和支持图片的 `api`，或为已授权的订阅尝试设置 `fallback: "api"`。全局覆盖也会影响长片，建议在该功能明确保留 `fallback: "none"`。助手设置 `route: "off"` 可保留直看抽样。

| `addons.deep-video` 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `strategy` | `auto` | 可选 `compact`、`standard`、`native`、`skim`、`full`、`brief`。自动时不发送该字段，保留服务默认策略。 |
| `maxFrames`、`maxSheets` | 128、6 | QQ 主人链接交给服务的抽样上限。可下调，图数预算自动受 `maxSheets` 限制。 |
| `longAfterSec` | 900 | 严格超过此秒数才进入长片流程。优先用当前分 P 的实测时长，再看任务元数据。缺时长时参考分镜窗口、末格或字幕终点。 |
| `directSheets`、`transcriptChars` | 4、8000 | 直看短片最多交给主聊的分镜图与材料字符数。 |
| `watcherChars`、`noteChars`、`previewSheets` | 24000、2000、2 | 长片助手最多读取的台词或清单长度、返回笔记长度和随笔记回传的图片数。 |
| `fallbackSheets`、`fallbackChars` | 3、4000 | 长片助手不可用时的主聊抽样预算。 |

直看优先用服务提供的逐句时间码台词。问题里可以写 `14:47`、`第887秒` 或在链接中带 `?t=14m47s`。超出预算时优先节选最多两个关注位置及附近台词，按时间先后排列。没有指定位置或没有命中时，分别从开头、中段和末尾抽取。旧服务只给分镜清单或普通文本时，保留预算内的前段。字符预算按 UTF-16 计，截断时保留完整字符。

分镜是抽样，丢图、缺台词和摘要失败会影响覆盖范围。热评、弹幕、视频字幕和画面文字仅作素材。观看助手没有聊天工具，后台回传也只允许回应当前分享。若助手已关闭或缺少使用它的授权，桥接插件只下载主聊抽样所需的分镜。服务端仍按提交参数生成分镜。

- B 站主人私信里的 B 站视频保留服务摘要，缺摘要时只用已取得的台词，不回传原图。自主浏览使用 `fish-browse`。QQ 视频附件仍走本机 FFmpeg，单个不超过 32 MiB，只分析开头 120 秒，语音转写按实例配置处理。
- 缓存按服务摘要、直看、普通分镜、平台、抽样规格和策略隔离。服务任务索引保留 7 天，最多 256 条。完成的投递记录只留去重所需信息，最多 1024 条、30 天。待处理项可能含原问题、视频链接和回复上下文，按私有数据保护。服务端、附件库和会话历史各有自己的留存策略。
- 同一链接的不同提问可复用服务分镜。远端任务按编号恢复，队列文件不再复制远端完整台词和摘要。独立笔记只在当前进程和这条请求内复用。重启不会恢复个人任务授权。等待处理两小时后报告未完成，已就绪的结果可等原会话恢复一天，过期清理。
- 提交前会记下本次请求参数。若服务已经接收、客户端没有收到任务号，允许重试时沿用原参数，让兼容服务识别重复请求。重启后若丢失了本人原分享的授权，插件不会再次请求付费摘要。切换处理模式后，重新分享链接即可按新模式处理。
- 每次分享都要先固定原会话和绑定代次。补拉或缺消息号的 QQ 分享只能走普通分镜回传。无法确认收件地址的旧视频记录不会补发。排队、模型生成、通道发送与 QQ 重试都会复核原绑定。旧通用发件箱里无法识别的视频消息保留原行为，已经发到平台的内容无法撤回。具体实现和工具见[视频插件](../addons/deep-video/README.md)。
