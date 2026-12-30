import { observeRoutineInput, settleRoutineChat, validateRoutineChat } from './routine-engine.js';

// Only a claimed human message can supply evidence. Prompt previews and snapshots
// can render several times; only one actual model turn reserves the opportunity.
export class RoutineTurns {
	constructor(db, config, observation = null) {
		this.db = db;
		this.config = config;
		this.observation = observation;
		this.turns = new Map();
	}

	claim(key, turn, origin, text, input = null) {
		const prev = this.turns.get(key);
		if (prev?.turn === turn && (!origin || prev.origin !== origin)) {
			this.close(key, 'unknown');
			this.turns.set(key, { turn, origin: null });
			return;
		}
		if (this.observation && origin === 'qq' && this.config()?.mode === 'shadow') {
			const row = prev?.turn === turn ? prev : { turn, origin, parts: new Map(), scope: input?.scope };
			if (row !== prev) this.close(key, 'unknown');
			if (!row.parts || !input?.id || row.scope !== input.scope || !Number.isSafeInteger(input.at) ||
				typeof text !== 'string' || row.parts.size >= 32) {
				this.close(key, 'unknown');
				this.turns.set(key, { turn, origin: null });
				return;
			}
			row.parts.set(input.id, { at: input.at, text });
			this.turns.set(key, row);
			return;
		}
		if (prev?.turn === turn && (prev.parts || prev.text === text)) return;
		this.close(key, 'unknown');
		this.turns.set(key, { turn, origin, text });
	}

	hint(key, signal) {
		const row = this.turns.get(key);
		if (!row?.origin || !signal || signal.aborted) return '';
		if (row.parts) return '';
		if (!row.evaluated) {
			row.evaluated = true;
			const text = typeof row.text === 'function' ? row.text() : row.text;
			row.pick = observeRoutineInput(this.db, this.config(), { origin: row.origin, text, now: Date.now() });
		}
		return row.pick && validateRoutineChat(this.db, this.config(), row.pick, Date.now()) ? row.pick.hint : '';
	}

	event(key, event) {
		const row = this.turns.get(key);
		if (!row || (event.data?.turn !== undefined && event.data.turn !== row.turn)) return;
		if (event.type === 'assistant/message' && row.pick) {
			const blocks = event.data?.message?.content;
			if (event.data?.interrupted || !Array.isArray(blocks) || blocks.some(b => b.type === 'tool-call')) return;
			row.reply = blocks.filter(b => b.type === 'text').map(b => b.text).join('').trim();
		}
		if (event.type !== 'turn/end') return;
		if (row.parts && event.data?.reason?.kind === 'completed' && this.config()?.mode === 'shadow') {
			this.observation.record(this.config(), row.scope, row.parts);
		}
		// A generated response is evidence of wording, never of playback or user action.
		let outcome = 'unknown';
		if (event.data?.reason?.kind === 'completed' && row.pick) {
			if (row.reply === '[不回]') outcome = 'skipped';
			else if ((row.pick.routine === 'workdayWakeup' ? /坐起来|掀被|起床|被窝|该起了/ : /去洗漱|去睡|先睡|关电脑|收工|歇着/).test(row.reply || '')) outcome = 'nudged';
		}
		this.close(key, outcome);
	}

	close(key, outcome) {
		const pick = this.turns.get(key)?.pick;
		this.turns.delete(key);
		if (pick) settleRoutineChat(this.db, pick.occKey, pick.claimId, outcome, Date.now());
	}
}
