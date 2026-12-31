import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

const MAX_BATCH = 8;
const MAX_PENDING = 12;
const MAX_AGE = 90 * 60_000;
const pending = new Set(['collecting', 'drawing', 'ready', 'returning']);
const labels = {
	collecting: '本轮已受理', drawing: '后台绘制中', ready: '等待原会话空闲验图', returning: '已交验图，等待回执',
	sent: 'QQ 回传已确认', queued: '已转 QQ 重发队列，请以投递记录为准',
	cancelled: '已取消', expired: '已超时，未回传', unknown: '回传结果待核对，不自动重发',
	failed: '未回传，不自动重画',
};
const hash = value => createHash('sha256').update(value).digest('hex');
const sameOwner = (a, b) => a.sessionId === b.sessionId && a.bindingId === b.bindingId &&
	a.source === b.source && a.account === b.account && (a.epoch ?? 0) === (b.epoch ?? 0);

// One batch per admitted turn. Only routing facts and finished image metadata
// survive a restart. Never replay a paid request, or persist its inputs.
export class DrawQueue {
	#batches = [];
	#live = new Map();
	#running = 0;
	#returning = false;
	#timer;
	#stopped = false;

	constructor({ file, allowed, deliver, now = Date.now, log = () => {} }) {
		this.file = file;
		this.allowed = allowed;
		this.deliver = deliver;
		this.now = now;
		this.log = log;
		if (!existsSync(file)) return;
		const rows = JSON.parse(readFileSync(file, 'utf8'));
		for (const batch of rows) {
			// Pending originals live only in memory. A crash cannot authorize
			// sending a draft, retaining it in the album, or buying another copy.
			for (const item of batch.items) if (item.result?.awaitingReview) {
				delete item.result;
				item.interrupted = true;
			}
			if (batch.status === 'collecting') batch.status = 'cancelled';
			if (batch.status === 'returning') batch.status = 'unknown';
			if (batch.status === 'drawing') {
				for (const item of batch.items) if (!item.result && !item.failed) item.interrupted = true;
				batch.status = 'ready';
			}
			if (batch.status === 'ready') this.#live.set(batch, { controller: new AbortController() });
			this.#batches.push(batch);
		}
		this.#persist();
		if (this.#live.size) this.#schedule();
	}

	#persist() {
		const cutoff = this.now() - 24 * 3600_000;
		this.#batches = this.#batches.filter((b, i, rows) =>
			pending.has(b.status) || (b.at >= cutoff && i >= rows.length - 24));
		mkdirSync(dirname(this.file), { recursive: true });
		const temp = this.file + '.new';
		writeFileSync(temp, JSON.stringify(this.#batches), { mode: 0o600, flush: true });
		renameSync(temp, this.file);
	}

	#schedule(ms = 2000) {
		if (this.#stopped || (this.#timer && ms > 0)) return;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#pump();
		}, ms);
		this.#timer.unref?.();
	}

	#save() {
		try { this.#persist(); }
		catch {
			this.close();
			this.log('error', '[character-draw] 后台绘图记录写入失败，已暂停队列，请核对实例存储。');
			return false;
		}
		return true;
	}

	submit({ session, turn, binding, inputIds, callId, valid }, run) {
		if (this.#stopped) return '后台绘图不可用，未提交。';
		const key = hash(JSON.stringify([binding.sessionId, binding.bindingId, turn, callId]));
		if (this.#batches.some(b => b.items.some(item => item.key === key))) return '这个绘图调用已经受理过，不要重复提交。';
		let batch = this.#batches.find(b => this.#live.get(b)?.session === session && b.turn === turn);
		if ((batch && !sameOwner(batch.binding, binding)) || !this.allowed(binding) || !valid()) return '本轮绘图来源已失效，未提交。';
		if (batch?.items.length >= MAX_BATCH || [...this.#live.keys()].reduce((n, b) => n + b.items.length, 0) >= MAX_PENDING)
			return '绘图队列已满，这张未受理。请等现有任务回传后再安排。';
		if (!batch) {
			batch = { id: randomBytes(6).toString('hex'), at: this.now(), turn, binding, inputIds: [], status: 'collecting', items: [] };
			this.#batches.push(batch);
			this.#live.set(batch, { session, valid, tasks: [], candidates: new Map(), controller: new AbortController() });
		}
		batch.inputIds = [...new Set([...batch.inputIds, ...inputIds])];
		batch.items.push({ key });
		this.#live.get(batch).tasks.push({ index: batch.items.length - 1, run });
		if (!this.#save()) return '绘图队列无法落盘，未提交。';
		this.#schedule();
		return '已受理后台绘图，批次 ' + batch.id + ' 第 ' + batch.items.length +
			' 张。还没出图，本轮结束后开始。同一请求的其它图可现在提交。提交完先简短回话，不要等、轮询、重复画或调用 read_image。完成后先验收，再给通过的图片配文回传。';
	}

	// The tool ticket expires after its step. A successful turn commits the
	// captured work; do not keep an agent, session or tool signal in a worker.
	finishTurn(session, data) {
		for (const [batch, live] of this.#live) {
			if (live.session !== session || data.turn !== batch.turn) continue;
			if (data.reason?.kind !== 'completed' || !live.valid()) return this.#cancel(batch);
			delete live.session;
			delete live.valid;
			batch.status = 'drawing';
			if (this.#save()) this.#schedule(0);
		}
	}

	discardTurn(session) {
		for (const [batch, live] of this.#live) {
			if (batch.status === 'collecting' && live.session === session) this.#cancel(batch);
		}
	}

	#cancel(batch, status = 'cancelled') {
		const live = this.#live.get(batch);
		this.#live.delete(batch);
		batch.status = status;
		for (const item of batch.items) if (item.result?.awaitingReview) delete item.result;
		live?.controller.abort();
		this.#save();
	}

	revoke(channelId, messageId) {
		for (const [batch, live] of this.#live) {
			if (batch.binding.source !== channelId || (messageId && !batch.inputIds.includes(String(messageId)))) continue;
			// Stop new sends immediately. After handoff, only the gateway knows
			// whether QQ already has the message and can still return a receipt.
			if (batch.status === 'returning') live.controller.abort();
			else this.#cancel(batch);
		}
	}

	query(binding, id, cancel) {
		const matches = this.#batches.filter(b => sameOwner(b.binding, binding) && (!id || b.id === id));
		if (cancel) {
			const running = matches.filter(b => this.#live.has(b));
			if (running.length > 1) return '有多批绘图，请指定要取消的批次 job_id。';
			const batch = running[0];
			if (!batch) return '没有可取消的绘图批次。';
			if (batch.status === 'returning') return '已进入验图回传，无法保证撤销，请核对实际消息。';
			this.#cancel(batch);
			return '已停止批次 ' + batch.id + ' 的等待和回传。已提交给绘图服务的请求仍可能计费。';
		}
		return matches.slice(-6).map(b => b.id + ' ' + labels[b.status] + '，已生成 ' +
			b.items.filter(i => i.result || i.sentOnly).length + '/' + b.items.length + ' 张').join('\n') || '没有匹配的绘图批次。';
	}

	#pump() {
		if (this.#stopped) return;
		for (const [batch, live] of this.#live) {
			// After commitment only the bounded delivery waiter can tell us
			// whether QQ accepted a send. Queue age is no longer a verdict.
			if (batch.status === 'returning') continue;
			if (this.now() - batch.at >= MAX_AGE) { this.#cancel(batch, 'expired'); continue; }
			if (batch.status === 'collecting') continue;
			if (!this.allowed(batch.binding)) { this.#cancel(batch); continue; }
			if (batch.status === 'drawing') {
				while (live.tasks.length && this.#running < 2) {
					const task = live.tasks.shift();
					this.#running++;
					void this.#run(batch, task, live);
				}
			} else if (batch.status === 'ready' && !this.#returning) {
				this.#returning = true;
				void this.#deliver(batch, live.controller.signal);
			}
		}
		if (this.#live.size) this.#schedule();
	}

	async #run(batch, { index, run, fix }, live) {
		const item = batch.items[index];
		const { signal } = live.controller;
		const valid = () => !signal.aborted && this.allowed(batch.binding);
		try {
			if (!valid()) return this.#cancel(batch);
			const result = await run(signal, valid, fix);
			if (signal.aborted) return;
			if (typeof result?.publish === 'function') {
				live.candidates.set(index, { result, run });
				item.result = { awaitingReview: true };
			} else if (result) item.result = result;
			else item.failed = true;
		} catch {
			item.failed = true;
			if (!signal.aborted) this.log('warn', '[character-draw] 后台单图未完成，保留同批其他结果。');
		} finally {
			this.#running--;
			if (!signal.aborted) {
				if (!valid()) this.#cancel(batch);
				else {
					if (batch.items.every(i => i.result || i.failed)) batch.status = 'ready';
					this.#save();
				}
			}
			this.#pump();
		}
	}

	async #deliver(batch, signal) {
		const live = this.#live.get(batch);
		try {
			const status = await this.deliver(batch, signal, () => {
				if (signal.aborted || !this.allowed(batch.binding)) return false;
				// Commit *before* handing off to DSH. A crash past this point
				// cannot safely distinguish an unseen result from a sent one.
				batch.status = 'returning';
				return this.#save();
			}, live.candidates);
			if (!this.#live.has(batch) || (status === 'busy' && batch.status === 'ready')) return;
			if (batch.status === 'returning' && !batch.redrawn && status?.redo?.size &&
				!signal.aborted && this.allowed(batch.binding) && this.now() - batch.at < MAX_AGE) {
				// Every replacement competes for the same two worker slots.
				// Only the live task has the authorized reference images and route.
				for (const [index, fix] of status.redo) {
					const candidate = live.candidates.get(index);
					if (!candidate?.result.canRedo) continue;
					live.tasks.push({ index, run: candidate.run, fix });
					live.candidates.delete(index);
					delete batch.items[index].result;
				}
				if (live.tasks.length) {
					// A second review cannot revive discarded images or override
					// the first decision to send an original without archiving it.
					for (const [index, candidate] of live.candidates) {
						if (status.keep?.has(index)) candidate.result.sendOnly = !status.keep.get(index);
						else {
							live.candidates.delete(index);
							delete batch.items[index].result;
							batch.items[index].failed = true;
						}
					}
					batch.redrawn = true;
					batch.status = 'drawing';
					if (this.#save()) this.#schedule(0);
					return;
				}
			}
			batch.status = status && !pending.has(status) && Object.hasOwn(labels, status) ? status : 'unknown';
		} catch {
			if (!this.#live.has(batch)) return;
			batch.status = batch.status === 'ready' ? 'failed' : 'unknown';
			this.log('warn', '[character-draw] 验图回传未确认，请检查任务状态。');
		} finally {
			this.#returning = false;
			if (this.#live.has(batch) && batch.status !== 'ready' && batch.status !== 'drawing') {
				for (const item of batch.items) if (item.result?.awaitingReview) delete item.result;
				this.#live.delete(batch);
				this.#save();
			}
		}
	}

	// Keep the deduplication key, never resurrect a deleted file on the
	// next ledger write, and leave the other items in a batch untouched.
	forgetPhoto(relPath, sha256, { checkOnly = false } = {}) {
		const matches = [], removed = new Map();
		if (!relPath || !sha256) return matches;
		for (const batch of this.#batches) {
			for (const [index, item] of batch.items.entries()) {
				if (item.result?.relPath !== relPath || item.result?.sha256 !== sha256) continue;
				if (pending.has(batch.status)) throw Object.assign(new Error('图片正在验收或发送，请稍后重试。'), { status: 409 });
				matches.push({ id: batch.id, sessionId: batch.binding.sessionId, index, count: batch.items.length });
				removed.set(item, item.result);
			}
		}
		if (!checkOnly && removed.size) {
			for (const item of removed.keys()) delete item.result;
			try { this.#persist(); }
			catch (error) {
				for (const [item, result] of removed) item.result = result;
				throw error;
			}
		}
		return matches;
	}

	close() {
		this.#stopped = true;
		clearTimeout(this.#timer);
		for (const live of this.#live.values()) live.controller.abort();
		this.#live.clear();
	}
}
