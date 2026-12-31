// 插件 Config 的结构（从 index.js 拆出来，免得那边太长；B站 / 抖音那部分在 config-platforms.js）
import { biliConfigSchema, douyinConfigSchema } from './config-platforms.js';
import { OWNER_RECALL_DEFAULTS } from './recall-limits.js';
import { RERANK_DEFAULTS } from './rerank.js';
import { DEFAULT_ONEBOT_URL } from './channels/onebot-endpoint.js';
import { DEFAULT_COMMAND_ALIASES } from './command-aliases.js';

export const DEFAULT_IDLE_MAX_PER_STREAK = 3;

export function fishSoulConfigSchema(z) {
	return z.object({
		masterQqUin: z.string().default(''),
		commandAliases: z.array(z.string()).default([...DEFAULT_COMMAND_ALIASES]),
		ownerBrain: z.object({
			route: z.string().default('siwc'), // 主人会话优先使用 siwc / acp / api
			effort: z.string().default('high'), // 仅用于 Gemini 4 Neon
			desktopEffort: z.string(),
			roomEffort: z.string(),
			backgroundSiwc: z.boolean(),
			acpModel: z.string(),
			fallbackApi: z.any()
		}).default({}),
		qq: z.object({
			ownerOnly: z.boolean().default(false),
			enabled: z.boolean().default(false),
			wsUrl: z.string().default(DEFAULT_ONEBOT_URL), // SnowLuma OneBot 11 正向 WS（Universal）
			accessToken: z.string().default(''),
			groupAllowList: z.array(z.string()).default([]), // 白名单：空 = 谁都不放行（默认拒绝）；群要在这里列出才会被回应
			allGroups: z.boolean().default(false), // 显式放开：true = 所有群（仍然只听点名）
			followUpCount: z.number().default(3),
			followUpSeconds: z.number().default(120),
			followUpSmart: z.boolean().default(false), // #59 她自己说"这轮聊完了"就不接着听（默认关）
			batchMs: z.number().default(3000),
			adaptiveBatch: z.boolean().default(true),
			batchMaxMs: z.number().default(20000),
			replyWindowMinutes: z.number().default(10),
			callNames: z.array(z.string()).default([]), // 叫这些名字也算点名；空 = 人格卡名字（≥2 个字才算）
			interject: z.object({ // 群里没点名时自己插一句（默认关）
				enabled: z.boolean().default(false),
				chance: z.number().default(0.05),
				cooldownMinutes: z.number().default(15),
				maxPerHour: z.number().default(3),
				keywords: z.array(z.string()).default([]),
				masterQuiet: z.boolean().default(true), // #59 主人在跟她聊时少插话（默认开）
				masterQuietMinutes: z.number().default(5) // 主人多久内说过话算"在聊"
			}).default({}),
			groupAdmin: z.object({ // 群管理：处理入群申请（默认关）
				enabled: z.boolean().default(false),
				groupId: z.string().default(''),
				autoApprove: z.boolean().default(true), // 关闭后私聊通知主人处理入群申请
				approveReason: z.string().default(''),
				rejectReason: z.string().default(''),
				requestPollSeconds: z.number().default(60) // 多久问一次有没有没处理的入群申请
			}).default({})
		}).default({}),
		attachments: z.object({ // QQ 附件：文本按批次内联，超长文本和二进制仅主人私聊可保存
			readText: z.boolean().default(true),
			saveBinary: z.boolean().default(false)
		}).default({}),
		lore: z.object({ // 世界书：扫描最近几条消息、每轮最多带几条、总字数预算（条目自己写了 scanDepth 的以条目为准）
			scanDepth: z.number().default(4),
			maxEntries: z.number().default(6),
			budgetChars: z.number().default(1200)
		}).default({}),
		backup: z.object({
			auto: z.boolean().default(true), // 每天自动备份 soul.db
			keep: z.number().default(7)
		}).default({}),
		// v0.7：按功能选模型（{ provider, model }，空 = DSH 默认模型）+ 单价（元 / 百万 token，只用来估花费）
		chatModels: z.dict(z.any()),
		models: z.dict(z.any()).default({}),
		backgroundModels: z.dict(z.any()).default({}),
		behavior: z.dict(z.any()),
		modelPrices: z.dict(z.any()).default({}),
		voice: z.object({ // 语音：听 QQ 语音、偶尔发语音（听 / 说可以各配一套地址和 key；空 = 沿用下面的 baseURL/apiKey）
			enabled: z.boolean().default(false),
			baseURL: z.string().default(''), // 听说共用（老配置）；ttsBaseURL / sttBaseURL 优先
			apiKey: z.string().default(''),
			sttBaseURL: z.string().default(''), // 听（ASR）单独用的地址，空 = 用上面的
			sttApiKey: z.string().default(''),
			ttsBaseURL: z.string().default(''), // 说（TTS）单独用的地址，空 = 用上面的
			ttsApiKey: z.string().default(''),
			sttModel: z.string().default(''),
			ttsModel: z.string().default(''),
			ttsVoice: z.string().default(''),
			ttsProvider: z.string().default(''), // 说的服务商：空 = 自动认；openai / mimo / volcengine / minimax / qwentts / stepfun
			volcAppId: z.string().default(''), // 火山引擎的 AppID（老版控制台）；空 = 新版 API Key 模式（key 填在 ttsApiKey）
			volcCluster: z.string().default(''), // 火山集群（V1 用），空 = volcano_tts；声音复刻填 volcano_icl
			volcResourceId: z.string().default(''), // 火山 V3 的 Resource ID，空 = seed-tts-2.0
			volcEndpoint: z.string().default(''), // 火山合成地址，空 = 按模式用官方地址
			speak: z.string().default('mirror'), // never / mirror（对方发语音时可以回语音）/ sometimes
			maxChars: z.number().default(60),
			ttsPerDay: z.number().default(30),
			sttPerDay: z.number().default(200),
			timeoutSec: z.number().default(60), // 单次请求最多等几秒（长句合成经常超过 20 秒）
			stepExpressive: z.boolean().default(false), // StepAudio-2.5/3+ QQ 语音表达控制（【语气】与 <cot>），默认关闭
			roomAllowRemoteStt: z.boolean().default(false), // 允许房间录音使用非本机转写地址（默认放行任意本机回环端口）
			ttsSpeed: z.number().default(1.0), // 语速（0.5~2.0，默认 1.0）
			ttsVolume: z.number().default(1.0), // 音量（0.1~2.0，默认 1.0）
			stepBaseInstruction: z.string().default(''), // 可选 QQ 表达语气基调（仅传 TTS，不进主聊提示词）
			pronunciationMap: z.array(z.string()).default([]) // 可选多音字词典（每条「原文/读音」，默认空）
		}).default({}),
		stickers: z.object({
			collect: z.boolean().default(true), // 她觉得好玩的表情包存进 _stickers
			perDay: z.number().default(10),
			// B站 私信能用平台自带的表情（写 `[doge]` 这种码，服务端自己渲染）。
			// 默认关：多一个外部请求，且面板是按账号的，开之前得先确认能拿到。
			biliPanel: z.boolean().default(false),
			biliPanelListed: z.number().default(30) // 提示词里最多列几个码（面板有 400+，放不下）
		}).default({}),
		images: z.object({ // 发图：打开后模型可以发工作区里任意图片（默认只发 _stickers 里的表情包）
			sendAny: z.boolean().default(false)
		}).default({}),
		slang: z.object({
			enabled: z.boolean().default(true), // 学群里的梗 / 说话风格
			minLines: z.number().default(60),
			intervalHours: z.number().default(6),
			expressions: z.boolean().default(true), // 学「什么场合怎么说」（只学别人的话、不带人名）
			privateChats: z.boolean().default(true) // 好友私聊也学（只在那个私聊里用）
		}).default({}),
		tools: z.object({
			web: z.object({
				primary: z.string(), secondary: z.string(),
				engines: z.dict(z.object({
					limit: z.number(), seconds: z.number(), apiKey: z.string(), baseURL: z.string()
				})),
				fetch: z.object({ mode: z.string(), url: z.string(), apiKey: z.string(), keyURL: z.string() }),
				// Legacy profiles. Explicit slots and a fetch mode take precedence.
				enabled: z.boolean().default(false),
				perDay: z.number().default(20),
				timeoutSeconds: z.number().default(15),
				allowFetch: z.boolean().default(false),
				routing: z.object({
					primary: z.string(), fallback: z.boolean(),
					parallelSeconds: z.number(), tavilySeconds: z.number(),
					parallelLimit: z.number(), tavilyLimit: z.number()
				}).default({}),
				provider: z.string().default('host'), // host | bocha | tavily | brave | searxng
				apiKeys: z.dict(z.string()).default({}), // 每个搜索服务各存一个 key，切换不丢
				baseURL: z.string().default(''), // SearXNG 地址
				extractURL: z.string().default(''), // 网页正文提取服务地址（空 = 环境变量或 http://127.0.0.1:8039/extract）
				videoSummarizerURL: z.string().default(''), // 视频分镜服务地址（空 = 环境变量或 http://127.0.0.1:8016）
				localVideoMaxMiB: z.number(), // 未设置时继承启动器的体积上限（1–256 MiB）
				localVideoMaxSeconds: z.number() // 未设置时继承启动器的时长上限（1–1800 秒）
			}).default({}),
			// #37 聊天会话（QQ / B站 / 抖音）放行哪些工具：memory 只放记忆 + 联网（默认）| master 主人的私聊会话放开宿主全部工具 | all 所有会话全放
			sessionAllow: z.string().default('memory')
		}).default({}),
		onboarding: z.object({ dismissed: z.boolean().default(false) }).default({}),
		storage: z.object({ auto: z.boolean().default(true), keep: z.number().default(0), warnMB: z.number().default(1024), freeMB: z.number().default(512) }).default({}),
		// 聊天原文存档（本地 SQLite，0600 权限）。
		// ⚠️ 默认开：它是记忆体系的「原始记录层」—— 睡前整理（Dream）要靠它核对记忆有没有记错
		//    （原来默认关 + 要显式列会话 = 这一层一直是空的，Dream 只能拿结论校验结论）。
		// channels 留空 = **所有会话**都记；填了就只记这些。
		chatArchive: z.object({ enabled: z.boolean().default(true), channels: z.array(z.string()).default([]), days: z.number().default(30) }).default({}),
		memory: z.object({ // v0.8 聊完自动记：一段聊天空下来 idleMinutes 分钟（或攒够 maxLines 句）就整理一次
			autoExtract: z.boolean().default(true),
			weeklyAuto: z.boolean().default(false),
			idleMinutes: z.number().default(10),
			maxLines: z.number().default(40),
			// Dream 复核时要不要拿「聊天原文」当参照（默认关）。
			// 关着就只看她已经记下的结论 —— 结论本身错了她发现不了。
			// 开了要配合 chatArchive（原文存在那）。取不到原文就自动退回只看记忆。
			transcriptReview: z.boolean().default(false),
			transcriptMaxLines: z.number().default(40) // 一次最多给多少条原文（夹到 1~200）
		}).default({}),
		growth: z.object({ // 她慢慢长出来的变化：聊完整理时攒证据，够了才生效（人格页可看 / 删 / 清空）
			enabled: z.boolean().default(true),
			autoApply: z.boolean().default(true) // false = 证据够了也先等主人确认
		}).default({}),
		relationship: z.object({ // 每个关系阶段怎么说话（空 = 内置说法）
			styles: z.dict(z.string()).default({})
		}).default({}),
		bili: biliConfigSchema(z), // B站：登录凭据不在这里（存 $DSH_HOME/fish-soul/bili-auth.json）
		desktopPet: z.object({
			enabled: z.boolean().default(true),
			trustedHosts: z.array(z.string()).default([]),
			share: z.any() // readShareConfig 验证显式的屏幕共享授权
		}).default({}),
		roomClimate: z.object({
			dbFile: z.string().default(''),
			sensors: z.array(z.any()).default([])
		}).default({}),
		douyin: douyinConfigSchema(z), // 抖音：登录态在专用浏览器的 profile 里，不在这里
		sessions: z.object({
			defaultPermissionPreset: z.string().default('auto'),
			workspacePath: z.string().default(''), // 空 = $DSH_HOME/fish-soul/workspace（专用工作区"鱼"）
			// #78 第 3 步：共享会话里回复发到哪。'source' = 这一轮从哪个通道进来就回哪（默认）；
			// 'qq' = 一律回 QQ（会话的主通道），B站 / 抖音 那边只当"听到的地方"
			replyTarget: z.string().default('source')
		}).default({}),
		embedding: z.object({
			enabled: z.boolean().default(true),
			baseURL: z.string().default(''),
			apiKey: z.string().default(''),
			model: z.string().default(''),
			timeoutMs: z.number().default(800)
		}).default({}),
		retrieval: z.object({
			fusionMethod: z.string().default('rrf'),
			rerank: z.object({
				enabled: z.boolean().default(RERANK_DEFAULTS.enabled),
				baseURL: z.string().default(RERANK_DEFAULTS.baseURL),
				model: z.string().default(RERANK_DEFAULTS.model),
				apiKey: z.string().default(RERANK_DEFAULTS.apiKey),
				maxCandidates: z.number().default(RERANK_DEFAULTS.maxCandidates),
				minScore: z.number().default(RERANK_DEFAULTS.minScore),
				timeoutMs: z.number().default(RERANK_DEFAULTS.timeoutMs)
			}).default({}),
			tierWeights: z.object({ recent: z.number().default(1.1), longTerm: z.number().default(1.2), weekly: z.number().default(0.9) }).default({}),
			topK: z.number().default(5),
			tokenBudget: z.number().default(1200),
			ownerTopK: z.natural().max(8).default(OWNER_RECALL_DEFAULTS.ownerTopK),
			ownerCharBudget: z.natural().max(4000).default(OWNER_RECALL_DEFAULTS.ownerCharBudget),
			ownerFallbackTopK: z.natural().max(8).default(OWNER_RECALL_DEFAULTS.ownerFallbackTopK)
		}).default({}),
		proactive: z.object({
			enabled: z.boolean().default(true),
			idleMaxPerStreak: z.number().default(DEFAULT_IDLE_MAX_PER_STREAK),
			activeHours: z.array(z.number()).default([8, 24]),
			idleTriggerHours: z.number().default(6),
			idleRepeatHours: z.number(),
			// #75：自走日程开关。关掉 = 不生成日程、不注入时段、不用忙/闲卡住主动与刷视频
			scheduleEnabled: z.boolean().default(true),
			shareMaxPerDay: z.number().default(1), // 0 关闭，正值沿用旧配置，主人 QQ 实际按滚动 24 小时封顶一条
			casual: z.object({
				enabled: z.boolean().default(false),
				hours: z.array(z.number()).default([8, 23]),
				minIdleMinutes: z.number().default(75),
				maxIdleMinutes: z.number().default(135),
				retryMinMinutes: z.number().default(120),
				retryMaxMinutes: z.number().default(180),
				maxPerDay: z.number().default(5),
				maxUnanswered: z.number().default(2),
				useSubscription: z.boolean().default(true)
			}).default({}),
			targets: z.object({
				masterCanonicalId: z.string().default('user:master'),
				masterPrivateChannelId: z.string().default(''),
				selfGroupChannelIds: z.array(z.string()).default([])
			}).default({})
		}).default({})
	});
}
