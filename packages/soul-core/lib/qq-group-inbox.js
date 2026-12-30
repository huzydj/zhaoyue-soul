import { sanitizeName } from './channels/onebot.js';
import { GroupHeat } from './behavior.js';
import { shouldAcceptMessage } from './channels/vendor/qq-bridge.js';
import { BACKLOG_LIMIT, BACKLOG_MAX_AGE_MS, POKE_GAP_MS } from './gateway-constants.js';
import { interjectScore } from './gateway-util.js';

// One instance per gateway. Inbound decides when to listen. Outbound reports
// actual replies here so follow-up, heat and interjection share one timeline.
export function groupInboxFor(gateway) {
	return gateway.groupInbox ??= new QqGroupInbox();
}

export function groupLine(name, userId, body) {
	// 用户输入的换行不能伪造下一位说话人，插件生成的【转发】等块保留格式。
	const flat = body.split(/(【[^】]*】)/).map((part, i) => i % 2 ? part : part.replace(/\s*\n\s*/g, ' ⏎ ')).join('');
	return `${sanitizeName(name || userId, userId)}：${flat}`;
}

class QqGroupInbox {
	heat = new GroupHeat();
	#groups = new Map();
	#pokes = new Map();
	#ownerAt = 0;

	clear() {
		this.heat = new GroupHeat();
		this.#groups.clear();
		this.#pokes.clear();
		this.#ownerAt = 0;
	}

	#group(channelId) {
		let group = this.#groups.get(channelId);
		if (!group) {
			group = { backlog: [], interjections: [], lastSpoke: 0, closedUntil: 0, follow: null };
			this.#groups.set(channelId, group);
		}
		return group;
	}

	noteOwner(timeMs) {
		const at = Number(timeMs);
		if (Number.isFinite(at)) this.#ownerAt = Math.max(this.#ownerAt, at);
	}

	heatOf(channelId, cfg) {
		if (!cfg.enabled) return { state: 'off', label: '', factor: 1, count: 0, speakers: 0 };
		return this.heat.state(channelId, cfg, this.lastSpokeAt(channelId));
	}

	acceptPoke(channelId, userId) {
		const key = `${channelId}#${userId}`;
		const now = Date.now();
		if (now - this.#pokes.get(key) < POKE_GAP_MS) return false;
		this.#pokes.set(key, now);
		return true;
	}

	lastSpokeAt(channelId) {
		return this.#groups.get(channelId)?.lastSpoke ?? 0;
	}

	recordReply(channelId, { interrupted, interject, closing }, cfg) {
		const group = this.#group(channelId);
		group.lastSpoke = Date.now();
		if (interrupted) return;
		const until = group.lastSpoke + cfg.followUpSeconds * 1000;
		if (closing && cfg.followUpSmart) {
			group.follow = null;
			group.closedUntil = until;
		} else if (interject && cfg.followUpCount > 0 && !group.follow) {
			group.follow = { 剩: cfg.followUpCount, 到: until };
		}
	}

	recall(channelId, messageId) {
		const group = this.#groups.get(channelId);
		if (group) group.backlog = group.backlog.filter(x => x.messageId !== messageId);
	}

	takeBacklog(channelId, exclude) {
		const group = this.#groups.get(channelId);
		if (!group) return [];
		const now = Date.now();
		return group.backlog.splice(0).filter(x => now - x.timeMs < BACKLOG_MAX_AGE_MS && !exclude.has(x.messageId))
			.slice(-10).map(x => x.line);
	}

	decide(m, cfg, { called, live, relation, isMaster, availability, heat, mood, random }) {
		const group = this.#group(m.channelId);
		const now = Date.now();
		const gate = shouldAcceptMessage({
			全听: false, 点名: m.mentioned || called, 接听: group.follow,
			条: cfg.followUpCount, 秒: cfg.followUpSeconds, 现在: now
		});
		if (live) group.follow = gate.接听;
		if (gate.收) {
			const reason = m.mentioned ? '点名' : called ? '叫了她的名字' : '接着听';
			if (called) m.mentioned = true;
			return { decision: 'reply', interject: false, reason };
		}

		const ij = cfg.interject;
		if (live && ij.enabled && now - group.lastSpoke >= ij.cooldownMinutes * 60_000 &&
			(availability() ?? 'idle') === 'idle') {
			group.interjections = group.interjections.filter(t => now - t < 3600_000);
			if (group.interjections.length < ij.maxPerHour) {
				const activity = heat();
				const busyCount = group.backlog.filter(x => now - x.timeMs < 60_000).length;
				let score = interjectScore({ text: m.text, base: ij.chance, keywords: ij.keywords, relation, isMaster, busyCount });
				if (ij.masterQuiet && this.#ownerAt > 0 && now - this.#ownerAt < ij.masterQuietMinutes * 60_000) score *= 0.2;
				if (group.closedUntil > now) score *= 0.25;
				score = Math.min(1, score * activity.factor * mood().interject);
				if (score > 0 && random() < score) {
					group.interjections.push(now);
					const label = ['hot', 'cooling'].includes(activity.state) ? ' · ' + activity.label : '';
					return { decision: 'reply', interject: true, reason: `自己想插一句（${Math.round(score * 100)}%）${label}` };
				}
			}
		}
		group.backlog = group.backlog.filter(x => now - x.timeMs < BACKLOG_MAX_AGE_MS);
		group.backlog.push({ line: groupLine(m.nickname, m.userId, String(m.text ?? '').slice(0, 120)),
			timeMs: m.timeMs, messageId: m.messageId });
		if (group.backlog.length > BACKLOG_LIMIT) group.backlog.shift();
		return { decision: 'ignore', interject: false, reason: '' };
	}
}
