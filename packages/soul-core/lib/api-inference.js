// 后台普通 API。仅消费宿主的流，订阅授权和会话选择留在路由层。
import { getKv, setKv } from './storage/kv.js';

const minimumM4 = { browse: 1024, mood: 1024, diary: 4096 };

export class ApiBudgets {
	constructor(db) {
		this.db = db;
		for (const mode of ['roomy', 'uncapped']) {
			let saved;
			try { saved = getKv(db, 'llm.' + mode, []); } catch { /* 尚未建库 */ }
			this[mode] = new Set(Array.isArray(saved) ? saved.slice(-50) : []);
		}
	}

	plan(target, rule, requested) {
		if (rule.maxTokens !== 'auto') return [{ cap: rule.maxTokens === 'uncapped' ? undefined : rule.maxTokens }];
		const key = [target.provider ?? '', target.model, rule.task ?? rule.feature].join('/');
		if (this.uncapped.has(key)) return [{ cap: undefined }];
		const minimum = target.provider === 'mnm' && target.model === 'MiniMax-M4' ? minimumM4[rule.feature] ?? 2048 : 0;
		const cap = Math.max(requested, minimum, this.roomy.has(key) ? rule.retryTokens : 0);
		const steps = [{ cap }];
		if (cap < rule.retryTokens) steps.push({ cap: rule.retryTokens, learn: 'roomy', key });
		// 只有明确截断才走最后一步。普通空答不会触发无上限请求。
		steps.push({ cap: undefined, learn: 'uncapped', key });
		return steps;
	}

	success({ learn, key }) {
		if (!learn) return;
		const saved = this[learn];
		saved.add(key);
		if (saved.size > 50) saved.delete(saved.values().next().value);
		try { setKv(this.db, 'llm.' + learn, [...saved]); } catch { /* 下次重启重新探测 */ }
	}
}

async function readReply(stream, signal) {
	let out = '', blockText = '', think = '', finish = '', empty = false, usage;
	for await (const chunk of stream) {
		if (signal.aborted) return { cancelled: true };
		const type = String(chunk?.type ?? '');
		if (type === 'text-delta') out += chunk.text ?? chunk.delta ?? '';
		else if (/reason|think/i.test(type)) think += chunk.text ?? chunk.delta ?? '';
		else if (type === 'block-end') {
			const b = chunk.block ?? {};
			if (b.type === 'text') blockText += b.text ?? '';
			else if (b.type === 'reasoning' && !think) think = String(b.text ?? b.reasoning ?? '');
		} else if (type === 'usage') usage = chunk.usage;
		else if (type === 'finish' || type === 'done') {
			const r = chunk.reason ?? chunk.finishReason;
			finish = typeof r === 'string' ? r : String(r?.kind ?? r?.unified ?? r?.type ?? '');
			if (finish === 'aborted') return { cancelled: true };
			if (finish === 'error') {
				if (r?.failure?.code !== 'EMPTY_RESPONSE') return { error: true, usage };
				empty = true;
			}
		} else if (type === 'error' || type === 'failure') return { error: true, usage };
	}
	const truncated = ['max-tokens', 'length'].includes(finish);
	const raw = out.trim() || blockText.trim();
	return { usage, truncated, raw, text: truncated || empty ? '' : raw, think: empty ? '' : think };
}

/** 同一个模型按计划重试。换 API 或额度变化不会重新走订阅，也不会把半截正文交给调用方。 */
export async function inferApi({ llm, target, rule, content, signal, current, budgets, record, maxTokens, strictImages, thinkFallback, onSend }) {
	const steps = budgets.plan(target, rule, maxTokens);
	let error;
	for (const step of steps) {
		const request = {
			...(target.provider ? { provider: target.provider, model: target.model } : {}),
			...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
			...(step.cap === undefined ? {} : { maxTokens: step.cap }),
			temperature: 0.7, signal
		};
		let result;
		for (;;) {
			if (!current()) return { cancelled: true };
			try {
				onSend?.();
				result = await readReply(llm.stream({ ...request, messages: [{ role: 'user', content }] }), signal);
			} catch (err) {
				if (err?.name === 'AbortError') return { cancelled: true };
				result = { error: true };
			}
			if (result.cancelled || !current()) return { cancelled: true };
			record(target.model, result);
			if (!result.error || strictImages || !content.some(b => b.type === 'image')) break;
			content = content.filter(b => b.type !== 'image');
		}
		if (result.text) {
			budgets.success(step);
			return result;
		}
		if (result.error) return { error: target.model + ' 调用失败' };
		error = target.model + (result.truncated ? ' 输出被截断' : ' 回了空内容');
		if (result.truncated || step.cap < rule.retryTokens && rule.maxTokens === 'auto') continue;
		// 兼容写日记的 JSON 兜底，截断、看图和订阅均不走这里。
		if (!strictImages && thinkFallback) {
			const json = result.think?.match(/\{[\s\S]*\}/)?.[0];
			if (json) return { text: json };
		}
		break;
	}
	return { error };
}
