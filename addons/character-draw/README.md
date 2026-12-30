# @zhaoyue-soul/addon-character-draw

可选的主人专用角色插画插件。支持纯文字生图、角色参考图和本轮主人上传的额外参考图。`brief` 按需读取近七次画史和[环境接口](../../docs/SENSOR-EXTENSION.md)提供的有效温度、湿度、光照值。传感器自由文本摘要和主人生活状态不进入绘图简报。`draw` 生成图片，`send_morning` 在授权通过后向主人 QQ 发送早安图。

## 配置实例

首次使用可只在实例 JSON 的 `addons` 中加入 `"character-draw": true`，按实例流程初始化并启动。登录后打开「角色 → 绘图设置」。按[面板和私人相册指南](PANEL.md)添加自己的接口或导入 ComfyUI 工作流，保存后对新任务生效。实际绘图需要自己可用的服务。只查看已有成图无需填写 API 密钥。

在 `ZHAOYUE_CONFIG` 指向的私有 JSON 中合并以下片段。按[实例说明](../../docs/INSTANCE.md)执行 `npm run init` 和 `npm run doctor`，再启动实例。

```json
{
  "addons": {
    "character-draw": {
      "toolName": "character_draw",
      "paths": {
        "configPath": "./resources/character-draw.json"
      }
    }
  }
}
```

将[绘图配置样例](./config.example.json)复制到示例所指的私有文件，按需修改角色、提示词、模型和画幅。实例中 `paths` 的相对路径按实例 JSON 所在目录解析。省略 `configPath` 时，默认使用 `$DSH_HOME/character-draw.json`，也兼容同一目录已有的 `zhaoyue-draw.json`。默认工作区为 `$DSH_HOME/fish-soul/workspace`。

- `refImage` 和 `fallbackRefImage` 可用绝对路径，或相对绘图工作区填写。留空且 `requireRefImage` 为 `false` 时，插件可以直接使用文字生图。有角色参考图时，可用 `include_user_images: true` 附上主人本轮从同一个 Web 或 QQ 私聊入口提供的服装、姿态等参考图。同轮补图按接收顺序合并。撤回、取消或进入新一轮后，请重新附图。
- 使用内置服务时，在私有环境中配置 `OPENAI_IMAGE_API_KEY` 或 `OPENAI_API_KEY`。Seedream 使用 `SEEDREAM_API_KEY`。三个预设分别控制日常、早安及壁纸生图。主引擎失败时可能将同一提示和参考图交给备用引擎。无需备用服务时将各预设的 `fallback` 改为 `"none"`。面板新增的服务不读取以上密钥。
- `toolName` 默认为 `character_draw`。绘图沿用主人的交互授权，房间语音需通过本轮声纹验证。B 站消息及其派生轮次不能调用绘图工具。请用 `read_image` 查看生成的图片后再决定是否发送。

## 谁决定画面和引擎

[配置示例](config.example.json)启用简短模式和严格跟随面板，示例里的服务别名和模型 ID 只作演示。已有配置不填新字段时仍按经典模板与原引擎选择方式运行。

- `promptMode: "concise"` 将创作建议交给主模型。先用 `{"action":"brief","scene":"daily"}` 获取写法、近期标签及适用的相册偏好。用一两句话写地点、动作与神情，需要时加一个视角或光源。默认生图请求只补身份、版式、服装和文字约束。自定义模板仍优先。`classic` 保留旧场景模板。
- `creativeGuide` 中的 `aesthetic`、`outfit`、`composition`、`avoid` 分别给出审美、服设、构图与避开项。它们不自动拼到生图请求。指定的场景风格在简短模式进入简报，在经典模式进入场景模板。
- `enginePolicy: "panel"` 让对话工具严格遵循配置，即使模型填写了另一个内置引擎。主服务失败后仍按配置的备用服务处理。`auto` 允许工具显式指定内置引擎，自定义目的地依然受保护。各场景可以覆盖全局策略，主服务和备用分别继承所在档位。显式选型的本地 CLI 用于手动调试。

## 主人 QQ 私聊后台绘图

在 QQ 主人私聊里，日常图和壁纸返回批次号。当前对话轮正常结束后，队列最多同时画两张，期间可以继续聊天。同一轮提交的多张图按请求顺序汇总，等原会话空闲后让角色看预览再配文。网关把配文和校验过的原件一起发为一条 QQ 消息。若部分图片失败，其余图片仍会交给角色。模型在这次配文时不能调用工具。早安图保留原有验图与推送步骤，其他获准入口仍按原流程同步返回。

- 用 `{"action":"status"}` 查看近期批次，或提供 `job_id` 查询单批。使用 `{"action":"cancel","job_id":"批次号"}` 停止等待和回传。撤回原提问也会取消尚可取消的工作。已交给绘图服务的请求仍可能计费，发出的消息无法保证撤回。
- 同一轮最多 8 张，所有待处理批次合计最多 12 张，90 分钟后过期。已完成记录保留一天内最近 24 批。任务记录位于 `$DSH_HOME/fish-soul/draw-jobs.json`，包含投递标识和成图摘要，不保存提示词或参考图。
- 重启后不重放付费任务。已完成的图可继续验收，中断的请求会注明结果待核对。已交接且回执不明的消息不会盲目重发。明确拒收后转交 QQ 重发队列的批次以投递记录为准。

## 选择画面

启用下方的 `defaultScene` 后，日常抓拍只需 `{"action":"draw","prompt":"坐在窗边折纸飞机"}`。镜头、光线、姿态和布局由本地模板补齐，明确写出的创意优先，不需要调用语言模型。

由伙伴自由搭配时，工具说明引导它先单独调用一次 `brief`，结合场景、已知天气、心情和最近七次画史设计，再把最终造型写进 `outfit`，用 `tags.outfit_style` 简记轮廓和配色。同批图片共用一次简报，各张尽量有变化。主人指定、服装参考、明确要求复刻或连续剧情优先。室内读数只反映室内环境。插件不查询外部天气，也不会把画史自动发给绘图服务。

直接调用 `draw` 的脚本仍能只填创意。需要按画史避重时，调用方请先读 `brief`。没有记录的搭配无法用于比较。避重属于创作建议，无法保证图片一定不同。

日常抓拍、四格漫画和手账使用同一个工具。调用时用 `prompt` 描述画面，用 `outfit` 指定替换服装，用 `text` 指定要写出的简体中文。漫画和贴纸可以只描述一个故事或主题。需要指定每格时，将动作和台词各写四行，按左上、右上、左下、右下一一配对。省略 `text` 时场景模板会要求画面无文字。请在发出前检查字形、分镜和角色特征。

```json
{
  "action": "draw",
  "scene": "sketchbook",
  "prompt": "窗边的水彩手账，人物端着热牛奶，清晨的阳光落在桌角",
  "outfit": "浅蓝色开衫",
  "text": "今天也要好好吃早餐"
}
```

| scene | 用途 | 默认画幅 |
|---|---|---|
| daily | 单幅日常抓拍 | 竖图 |
| morning | 早安图，使用 morning 档 | 竖图 |
| cinematic | 电影感氛围插画 | 横图 |
| sketchbook | 手账、便签 | 竖页，OpenAI 1k 为 1024×1280，其他分辨率或 Seedream 采用对应竖幅尺寸 |
| comic | 左上到右下阅读的四格漫画 | 竖图 |
| sticker | 2×2 排列的四枚贴纸，保留合集并自动分割入库 | 方图 |
| design | 正背面、表情与配饰设定表 | 横图 |
| wallpaper | 沿用 wallpaper 档 | 竖图 |

在网关里用 `scene: "sticker"` 绘图时，工具保留一张原始合集和一条画史，按左上、右上、左下、右下分割为独立的 512×512 白底 PNG。设置 `save_stickers: false` 可只保留合集。独立命令行绘图不连接表情库。

```json
{"action":"draw","scene":"sticker","prompt":"兴奋举手\n委屈垂耳\n叉腰鼓脸\n抱枕打瞌睡","text":"好耶！\n呜呜\n哼！\n晚安"}
```

四行动作或四行配字用于命名和本地标签匹配。只有一句主题时按编号保存，可在表情面板查看、改名、删除。标签依据输入推断，请看图确认顺序。QQ 沿用现有的感觉选图语法，例如 `![开心](_stickers/@开心)`。自绘与收藏的图片一起参与匹配，入库本身不会发消息。后台向量更新只接受当前模型的结果。运行中更换模型后，旧批次不会覆盖新向量，向量不可用时仍可按本地标签选图。

出图前会检查 DSH 附件组件提供的 sharp。缺少解码器时不会发起付费请求，离线预览仍可用。插件完整解码服务返回的 PNG、JPEG 或 WebP 后才保存原文件。分割依赖格间留白，分隔不清或出现空格时保留原图，不自动重画。每枚按内容去重，共用原有库容量，不占每日收藏额度。容量不足时按顺序保存可放入的部分，工具返回实际结果。

- `mode` 保留原有三个档位。指定 `scene` 时使用场景布局和 `characterFeatures`，简短模式下纯文本请求也能使用身份特征。将角色专属的发色、瞳色、发饰位置写入私有配置，勿在这里混入单幅或禁字要求。
- 可将 `defaultScene` 设为 `daily` 启用默认场景。经典模式未配置默认场景且调用未指定场景、服装、文字时，沿用原先的单图、多图或纯文本提示词。额外参考图始终在角色主图之后。
- `scenes` 中的同名条目可覆盖 `engine`、`quality`、`complexity`、`resolution`、`aspect`、`fallback`，可用 `style` 替换该场景默认的镜头和风格建议，布局保持不变。文件配置与插件内覆盖项按场景和预设逐字段合并。只改画风会保留原引擎和 `fallback: "none"`。自动选型时会跳过未配置的备用模型，首选模型无效会直接报错。显式画幅优先。允许显式指定时只尝试所指定的引擎。可在 `engines.sunburst25` 单独填写旧版模型 ID，使用这个别名时省略复杂度。请先确认自己的服务支持所选模型和尺寸。

以下是可合并到已有配置的示例。请保留现有引擎映射和早安任务 ID。

```json
{
  "defaultScene": "daily",
  "characterFeatures": "戴蓝色发带，棕色短发",
  "scenes": {
    "daily": { "engine": "flare", "quality": "high", "complexity": "medium" },
    "comic": { "engine": "sunburst", "quality": "high", "complexity": null },
    "design": { "engine": "sunburst", "resolution": "4k", "quality": "max", "complexity": "high" }
  }
}
```

## 画史与避重

日常图成功落盘后追加一条生成记录，保存日期、相对路径、场景、画幅、实际模型和简短标签，此画史不保存完整提示词、图中文字或参考图。私人相册另存创作详情，详见[面板说明](PANEL.md)。建议随绘图传入 `tags.pose`、`tags.camera`、`tags.lighting` 等，供 `brief` 归纳最近七张图。预览、失败和取消不会记入画史。若裁切中取消，已经保存的原始合集仍可在输出目录找到。

早安档只在确认发送后记入历史。日常图随后用于早安推送时，简报把同一路径的生成记录和确认回执合成一项。只补充一个标签时，沿用原图的其他标签、画幅、场景和引擎。写入失败时请保留已生成图片，检查画史目录，无需重复生图。

## 早安推送

默认使用当前实例的 QQ 网关。先配置并绑定主人 QQ，确认该会话可发信。只有主人 QQ 私聊或已核实的早安排程能调用 `send_morning`。自动推送时，在同一主人会话创建每日任务，把真实任务 ID 填入绘图配置的 `morning.scheduleId`。插件每次核验时重新读取该配置。留空会关闭排程授权。此字段本身不会创建任务。

仅允许使用绘图输出目录（默认 `_generated/`）内的 PNG、JPEG 或 WebP 普通文件。插件按扩展名和文件头检查，大小上限为 10 MiB。原生网关收到的图片与用于去重的图片来自同一份数据。

- 每天按图片内容去重。发送前在 `$DSH_HOME/fish-soul/morning-receipts/` 预留回执。只有拿到有效的消息 ID 才写入画史，默认位置为 `$DSH_HOME/fish-soul/draw-history.jsonl`。
- 明确未发或遭拒会释放预留。超时、回执无效或发送结果不明时保留待核对记录。请先核查实际消息，避免重复发送。
- 有自有发送程序时，可显式指定 `paths.qqSendPath`。该 Node 脚本依次接收配文和文件绝对路径，环境中有 `DSH_HOME`、`QQ_TARGET` 和 `FISH_QQ_EXPECTED_SESSION`。脚本自行核验接收人、绑定和文件，成功时仅输出 `已发送 message_id=12345`（换成真实 ID）。明确未发时退出码 2 且标准错误为 `QQ 未发送`，拒收时退出码 1 且标准错误为 `QQ 已拒收`。脚本缺失或失败不会改走网关再发。嵌入式调用可传 `deps.runQqSend`，优先级高于脚本。

## 离线预览

在仓库根目录执行，先给 `DSH_HOME` 设置私有状态目录。独立命令读取该目录下的绘图配置，不读取实例 JSON 的插件覆盖项。以下命令不会调用生图服务或发送消息。

```sh
node addons/character-draw/draw-engine.mjs brief
node addons/character-draw/draw-engine.mjs draw --scene sketchbook --prompt "窗边读书" --text "早上好" --dry-run
node addons/character-draw/draw-engine.mjs draw --mode chat --aspect portrait --prompt "窗边读书" --dry-run
```

独立的 `send_morning` 命令没有已授权的网关会话。使用自有脚本时需另外传 `--qq-send`、`--owner` 和 `--session-id`。常规推送请使用插件。
