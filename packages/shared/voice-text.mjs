// Pure text operations shared by DSH and desktop prompts. No audio backend
// or transport should be loaded just to project or clean a reply.
/** 按 CommonMark 围栏规则跟踪代码块状态（记录字符类型与开围栏长度，四反引号内含三反引号不误闭合）。 */
function updateFenceState(line, fence) {
	const s = String(line ?? '');
	if (fence === null) {
		const open = s.match(/^\s*(`{3,}|~{3,})/);
		if (!open) return { fence: null, toggled: false };
		const ch = open[1][0];
		// 反引号围栏的 info string 不能再包含反引号
		if (ch === '`' && s.slice(open[0].length).includes('`')) return { fence: null, toggled: false };
		return { fence: { ch, len: open[1].length }, toggled: true };
	}
	const close = s.match(/^\s*(`{3,}|~{3,})\s*$/);
	if (close && close[1][0] === fence.ch && close[1].length >= fence.len) {
		return { fence: null, toggled: true };
	}
	return { fence, toggled: false };
}

/**
 * 把纯文本路径里可能残留的语音控制标记（行首 `[语音]`、行首 `【语气：…】`、`<cot ...>`/`</cot>`）
 * 统一剥成自然口语正文，避免过程说明、跨端转达、动态/评论、桌宠或房间字幕漏出控制符。
 */
export function stripVoiceControls(input) {
	const raw = String(input ?? '');
	if (raw === '') return '';
	const lines = raw.replace(/\r\n?/g, '\n').split('\n');
	const out = [];
	let fence = null;
	for (const line of lines) {
		const st = updateFenceState(line, fence);
		fence = st.fence;
		if (st.toggled || fence !== null) { out.push(line); continue; }
		let cur = line.replace(/^[^\S\r\n]*\[语音\][^\S\r\n]*/u, '');
		cur = cur.replace(/^[^\S\r\n]*【语气[：:][^】\n]*(?:】|$)[^\S\r\n]*/u, '');
		cur = cur.replace(/<\/?cot\b[^>]*(?:>|$)/gi, '');
		out.push(cur);
	}
	return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 基于原始行边界（且按 CommonMark 围栏规则跳过代码块）拆分普通文字块与真实 `[语音]` 块。
 * 必须在 `stripModelTags()` 之后、`deAi()` / `splitChat()` 之前执行：
 *  - 代码块内的 `[语音]` 始终留在 `text` 块，即使后续 `deAi` 去掉围栏也不会被误激活成语音；
 *  - 句中提及 `[语音]` 即使后续被 `splitChat` 拆到行首也不会被误激活成语音；
 *  - 裸 `[语音]` 后紧跟（含中间空一行）的 `【语气：…】` / 台词及跨多行 `<cot>` 块会收拢进同一语音块，防止残片漏出。
 * @returns {Array<{kind: 'text'|'voice', raw: string}>}
 */
export function splitVoiceBlocks(input) {
	const raw = String(input ?? '');
	if (raw.trim() === '') return [];
	const lines = raw.replace(/\r\n?/g, '\n').split('\n');
	const blocks = [];
	let textBuf = [];
	let fence = null;
	const flushText = () => {
		const joined = textBuf.join('\n').trim();
		if (joined !== '') blocks.push({ kind: 'text', raw: joined });
		textBuf = [];
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const st = updateFenceState(line, fence);
		fence = st.fence;
		if (st.toggled || fence !== null) {
			textBuf.push(line);
			continue;
		}
		if (/^[^\S\r\n]*\[语音\]/u.test(line)) {
			flushText();
			let voiceLine = line.trim();
			// 处理模型把 `[语音]` 单独写一行（含中间隔一个空行）、下一行才写 `【语气：…】台词` 的情况
			if (voiceLine === '[语音]') {
				let j = i + 1;
				if (j < lines.length && lines[j].trim() === '' && j + 1 < lines.length && /^[^\S\r\n]*【语气[：:]/u.test(lines[j + 1])) j++;
				if (j < lines.length && lines[j].trim() !== '' && !updateFenceState(lines[j], null).toggled && !/^[^\S\r\n]*\[语音\]/u.test(lines[j])) {
					voiceLine = `[语音] ${lines[j].trim()}`;
					i = j;
				}
			}
			// 跨多行未闭合 `<cot ...>`：向后收拢直到闭合或遇围栏/新 `[语音]`（上限 6 行），防止 `</cot>` 漏成单独气泡
			const openCotCount = (s) => (s.match(/<cot\b[^>]*>/gi) ?? []).length;
			const closeCotCount = (s) => (s.match(/<\/cot>/gi) ?? []).length;
			let absorbed = 0;
			while (openCotCount(voiceLine) > closeCotCount(voiceLine) && absorbed < 6 && i + 1 < lines.length) {
				const nxt = lines[i + 1];
				if (updateFenceState(nxt, null).toggled || /^[^\S\r\n]*\[语音\]/u.test(nxt)) break;
				if (nxt.trim() !== '') voiceLine = `${voiceLine} ${nxt.trim()}`;
				i++;
				absorbed++;
			}
			blocks.push({ kind: 'voice', raw: voiceLine });
			continue;
		}
		textBuf.push(line);
	}
	flushText();
	return blocks;
}

/**
 * 把单换行起头的 `[语音]` 行规整成前后空一行的独立段落（按 CommonMark 规则跳过代码块内），
 * 避免模型忘记空行时既阻塞 `splitChat` 拆条、又让 `[语音]` 漏成纯文本发出。
 */
export function normalizeVoiceParagraphs(input) {
	const raw = String(input ?? '');
	if (!raw.includes('[语音]')) return raw;
	const lines = raw.replace(/\r\n?/g, '\n').split('\n');
	const out = [];
	let fence = null;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const st = updateFenceState(line, fence);
		fence = st.fence;
		if (st.toggled || fence !== null) {
			out.push(line);
			continue;
		}
		if (/^[^\S\r\n]*\[语音\]/u.test(line)) {
			if (out.length > 0 && out[out.length - 1].trim() !== '') out.push('');
			out.push(line.trim());
			if (i + 1 < lines.length && lines[i + 1].trim() !== '') out.push('');
			continue;
		}
		out.push(line);
	}
	return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

export function isStepfunTts(baseURL, model, provider = '') {
	if (provider === 'stepfun') return true;
	if (provider !== '') return false;
	const host = String(baseURL ?? '').toLowerCase();
	const m = String(model ?? '').toLowerCase();
	return host.includes('stepfun') || /^step(?:audio|[-_]tts)/i.test(m);
}

/** StepAudio-2.5 / 3+ 系列支持 instruction / 内联情绪标签表达控制。 */
export function isStepExpressiveModel(baseURL, model, provider = '') {
	return isStepfunTts(baseURL, model, provider)
		&& /^stepaudio-(?:2\.5|[3-9](?:\.\d+)?)-tts(?:-[a-z0-9._-]+)?$/i.test(String(model ?? '').trim());
}

export function stepExpressivePromptLines(v, channel = 'room') {
	if (!(v?.stepExpressive === true && isStepExpressiveModel(v?.ttsBaseURL, v?.ttsModel, v?.ttsProvider))) return [];
	if (channel === 'companion') {
		return ['如需精细控制朗读语气，可在动作标签后（或回复开头）写【语气：轻声温柔/俏皮/开心…】定整句语气；需要局部轻笑、叹气、压低声音、撒娇时，只把那一小句用 <cot text=轻笑>…</cot> 包住（最多 2～3 处、每处简短，可与【语气】组合）。'];
	}
	if (channel === 'desktop-pet') {
		return ['[语音表达控制] 可选：可在回复开头写【语气：轻声温柔/俏皮/开心/害羞/担心/困倦…】定整句语气（也联动桌宠表情）；需要局部轻笑、叹气、压低声音、撒娇时，只把那一小句用 <cot text=轻笑>…</cot> 包住（最多 2～3 处、每处简短，别把整段包进一个大标签），可与【语气】组合。不要加 [语音] 前缀。'];
	}
	return ['[语音表达控制] 可选：可在回复开头写【语气：俏皮/害羞/轻声温柔/开心…】定整句语气（用俏皮、害羞、惊讶、悲伤、生气、困倦时还能联动房间屏幕表情）；需要局部轻笑、叹气、压低声音、撒娇时，只把那一小句用 <cot text=轻笑>…</cot> 包住（最多 2～3 处、每处简短，别把整段包进一个大标签），可与【语气】组合。不要加 [语音] 前缀。'];
}
