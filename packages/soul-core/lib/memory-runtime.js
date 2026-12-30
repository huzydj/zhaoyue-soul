import { growthConfig } from './growth.js';
import { ownerDigestPrompt, recordTogether, ownerChannel } from './together.js';
import { CHARACTER_ID, fishSoulDir } from './storage/instance.js';
import { WeeklyCompressor } from './weekly.js';
import { MemoryArchive } from './storage.js';
import { ChatArchive } from './chat-archive.js';
import { BackupService } from './backup.js';
import { HistoryImporter } from './history-import.js';
import { ChatJournal, ChatDigester } from './soul-memory.js';
import { makeMoodJudge, DiaryWriter } from './behavior.js';
import { recallSync } from './retrieval.js';
import { ownerWorksDigestPrompt, recordDigestedWorks } from './media-memory.js';
import { MediaIngestor } from './media-ingest.js';
import { LifeEngine } from './life.js';
import { RoutineTurns } from './routine-turns.js';
import { openObservation } from './routine-observation.js';
import { activeOwnerBinding } from './session-binding.js';
import { OWNER_WEB_CHANNEL_ID } from './gateway-constants.js';
import { ownerSources } from './background-ownership.js';
import { checkRoutineDue, isCasualChannelBusy } from './gateway-proactive.js';
import { backgroundRule } from './background-policy.js';

// Construction is separate from activation so a failed boot never launches
// background extraction, proactive messages or maintenance timers.
export function createMemoryServices({
	db, clock, getConfig, log, worker, llmRouter, persona, channels, gateway, testHooks, resources
}) {
	const { voice, browser, biliSocial } = channels;
	const hook = testHooks.douyin ?? {};
	const personaBrief = () => String(persona.staticText ?? '').replace(/\s+/g, ' ').slice(0, 300);
	const chatArchive = new ChatArchive({ getConfig, log, identityDb: db });
	const journal = new ChatJournal({
		keepRecent: 50, db, autoExtract: () => getConfig().memory?.autoExtract !== false,
		onAdd: (channel, line) => chatArchive.add(channel, line)
	});
	const storage = new MemoryArchive({ db, getConfig, clock, isIdle: () => !digester.busy, log });
	const observation = openObservation(fishSoulDir(), () => persona.name);

	resources.defer(() => observation?.close());
	resources.defer(() => chatArchive.stop());
	resources.defer(() => storage.stop());
	const routineTurns = new RoutineTurns(db, () => getConfig().routines, observation);
	const callLlm = (prompt, opts) => llmRouter.call(prompt, opts);
	function getOwner() {
		const row = gateway.ownerAnchorSession?.({ remember: false });
		const web = row?.channel_id === OWNER_WEB_CHANNEL_ID && row.channel === 'hub'
			? activeOwnerBinding(gateway, row.session_id, row.id) : null;
		return ownerSources(getConfig(), web);
	}

	const deliver = (channelId, reason, meta) => gateway.triggerProactive(channelId, reason, meta);
	const life = new LifeEngine({
		db, clock, getConfig, getOwner, callLlm, deliver, log,
		checkRoutineDue: () => checkRoutineDue(gateway),
		casualBlocked: (channelId) => isCasualChannelBusy(gateway, channelId),
		casualHomeDir: () => fishSoulDir(),
		transcripts: chatArchive, routineObservation: observation,
		browse: (opts) => (browser.runAutonomous ?? browser.run).call(browser, opts),
		douyinBrowse: (opts) => {
			const client = channels.douyinBrowser;
			return client && (client.runAutonomous ?? client.run).call(client, opts);
		},
		douyinReady: () => channels.douyinBrowser?.ready === true,
		note: (k, x) => gateway.note(k, x),
		social: (x) => { biliSocial.maybePost(x); channels.douyinSocial?.maybePost(x); },
		douyinShareTarget: () => '', // 目标只按昵称可找，身份未验证时走 QQ

		persona: () => ({ name: persona.name, brief: personaBrief(), routine: persona.routine ?? '' })
	});

	function ownerByName(name) {
		const rows = db.prepare('SELECT canonical_id FROM person WHERE display_name = ? LIMIT 2').all(name);
		return rows.length === 1 ? `user:${rows[0].canonical_id}` : null;
	}
	// ── v0.8 聊完自动记：一段聊天空下来就整理（事实 / 她自己说过的话 / 小结 / 好感和情绪）──
	const digester = new ChatDigester({
		db, clock, journal, worker, log, getOwner,
		masterChannelId: () => ownerChannel(getConfig()),
		ownerDigestPrompt: () => [
			growthConfig(getConfig().growth).enabled ? ownerDigestPrompt : '',
			ownerWorksDigestPrompt
		].filter(Boolean).join('\n'),
		onOwnerDigest: (batch) => {
			if (growthConfig(getConfig().growth).enabled) recordTogether(db, batch);
			recordDigestedWorks(db, worker, batch);
		},
		callLlm: llmRouter.bound('extract'),
		getConfig: () => { const m = getConfig().memory ?? {}; return { enabled: m.autoExtract, idleMinutes: m.idleMinutes, maxLines: m.maxLines }; },
		// 相关的 + 最近更新的（这样"不学吉他了"能找到旧的那条去替换）
		related: (ownerId, text) => {
			const hit = recallSync({ db, clock, config: { topK: 12 }, characterId: CHARACTER_ID, ownerId, query: text.slice(-1500), vec: null, historical: false }).filter((m) => m.owner_id === ownerId);
			const seen = new Set(hit.map((m) => m.id));
			return [...hit, ...db.prepare(`SELECT * FROM memory WHERE character_id = '${CHARACTER_ID}' AND owner_id = ? AND status = 'active' AND valid_to IS NULL AND kind NOT IN ('episode', 'weekly')
				ORDER BY updated_at DESC LIMIT 10`).all(ownerId).filter((m) => !seen.has(m.id))];
		},
		findOwnerByName: ownerByName,
		personaName: () => persona.name,
		growth: () => growthConfig(getConfig().growth),
		titleOf: (c) => gateway.titleOf(c),
		note: (kind, x) => gateway.note(kind, x),
		idleMsOverride: hook.digestIdleMs
	});
	// ── v0.9：每轮判断心情（默认关）+ 每晚写日记（可选发 QQ 空间）──
	const noteAct = (k, x) => gateway.note(k, x);
	const judgeMood = makeMoodJudge({ db, clock, callLlm: llmRouter.bound('mood'), getConfig, personaName: () => persona.name, recentEntries: (c, ownerId) => journal.recentEntries(c, 4, ownerId), note: noteAct });
	const diary = new DiaryWriter({
		db, clock, worker, callLlm: llmRouter.bound('diary'), getConfig, getOwner, personaName: () => persona.name, life, findOwnerByName: ownerByName, note: noteAct, log,
		llmError: () => llmRouter.lastError ?? '',
		qzone(content) {
			if (!channels.channel?.connected) throw new Error('QQ 未连接');
			return channels.channel.call('send_qzone_msg', { content });
		}
	});
	const weekly = new WeeklyCompressor({ db, clock, worker, callLlm: llmRouter.bound('diary'), getOwner, getConfig: () => getConfig().memory ?? {}, log, beforeRun: () => storage.snapshot({ maxAgeMs: 24 * 3600_000 }) });
	function importModel(task) {
		return async (prompt, opts) => {
			if (backgroundRule(getConfig(), 'import', task).route === 'off') throw new Error(`${task} 模型已停用`);
			try {
				return await callLlm(prompt, { ...opts, feature: 'import', task, strictImages: task === 'importVision' });
			} catch {
				throw new Error(`${task} 模型不可用，请检查模型与附件配置`);
			}
		};
	}
	const mediaIngestor = new MediaIngestor({
		db, clock, worker,
		callTextLlm: importModel('importText'),
		callVisionLlm: importModel('importVision'),
		personaName: () => persona.name,
		getTranscribe: () => voice?.readyFor?.('stt') ? (wav) => voice.transcribe(wav, { allowEmpty: true }) : null,
		log,
		onComplete: (job, binding) => {
			if (!job?.notify_channel || !binding?.owner || gateway.stopped) return;
			const ch = job.notify_channel;
			if (!ch.startsWith('private:') || binding.source !== ch || !gateway.canDeliverBoundReply(binding, ch)) return;
			const arcPart = job.arc ? `（${job.arc}）` : '';
			const text = job.status === 'done'
				? `《${job.title}》${arcPart}我看完记进作品库啦（W${job.work_id}，整理了 ${job.chunks_added} 段剧情/细节）。${job.reaction ? `\n${job.reaction}` : ''}`
				: `《${job.title}》${arcPart}${job.status === 'partial' ? '只整理了一部分' : '没能读完'}（已落库 ${job.chunks_added || 0} 段），请在作品库查看原因。`;
			// Use the same ordered queue and revalidate the original account and
			// binding before the actual send, including after a reconnect.
			try {
				gateway.outbox.enqueue({ channelId: ch, title: '作品消化', segs: [{ type: 'text', data: { text } }], text, meta: binding });
			} catch { log('warn', '[fish-soul] 作品消化回传 QQ 未能入队'); }
		}
	});
	// ── 备份（每天一次 VACUUM INTO，留最近几份）+ 聊天记录导入 ──
	const backup = new BackupService({ db, getConfig: () => getConfig().backup ?? {}, log });
	const historyImporter = new HistoryImporter({
		db, clock, worker, log,
		callLlm: (prompt, opts) => callLlm(prompt, { ...opts, feature: 'import', task: 'importHistory' }),
		// 导入后的补整理仍属于批处理，即便最新 50 条里刚好没有导入记录。
		life: { runDream: (id) => life.runDream(id, { imported: true }) },
		personaName: () => persona.name,
		masterQq: () => String(getConfig().masterQqUin ?? ''),
		selfQq: () => String(channels.channel?.selfId ?? '')
	});

	resources.defer(() => life.stop());
	resources.defer(() => digester.stop());
	resources.defer(() => diary.stop());
	resources.defer(() => weekly.stop());
	resources.defer(() => mediaIngestor.stop());
	resources.defer(() => backup.stop());
	resources.defer(() => historyImporter.cancel());

	function start() {
		storage.start();
		chatArchive.start();
		life.start();
		digester.start(hook.digestEveryMs ?? 30_000);
		diary.start(hook.diaryEveryMs ?? 5 * 60_000);
		weekly.start();
		backup.start();
	}

	return {
		chatArchive, journal, storage, life, routineTurns, digester, judgeMood, diary,
		weekly, mediaIngestor, backup, historyImporter, start
	};
}
