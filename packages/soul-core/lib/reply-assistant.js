import { extractText, extractImageBlocks } from './channels/vendor/qq-bridge.js';
import { qqAnswer } from './qq-reply-gate.js';
import { settleQqAnswer } from './qq-reply-drafts.js';

// Update the unsent draft. Only tool progress is eligible for immediate output.
export function acceptAssistantReply(st, event, toolCalls, hasExternalTool) {
	const d = event.data;
	const merging = st.qqInput && st.stepNotice === 'draft-replaced';
	st.stepNotice = merging && toolCalls.length ? 'draft-replaced' : '';
	if (d.interrupted || (st.replyBinding && toolCalls.length)) {
		// A blocked tool declaration can stay visible, but its draft and
		// progress cannot reach the transport.
		if (d.interrupted) settleQqAnswer(st, event);
		st.text = '';
		st.images = [];
		return;
	}
	const raw = extractText(d.message);
	const images = extractImageBlocks(d.message);
	const checkPhase = (st.qqAdmitted || st.replyBinding) && !toolCalls.length;
	const answer = checkPhase ? qqAnswer(d.message, raw) : { text: raw };
	const text = settleQqAnswer(st, event, { ...answer, hasImages: images.length > 0, hasTools: toolCalls.length > 0 });
	if (hasExternalTool && text !== '') {
		st.text = '';
		st.images = images;
		return text;
	}
	if (st.stepNotice === 'qq-answer-held') {
		st.text = '';
		return;
	}
	if (text !== '') {
		st.text = text;
		st.images = images;
	} else {
		// A commentary-only answer cannot resurrect the preceding tool prose.
		if (checkPhase) st.text = '';
		if (images.length > 0) st.images = st.images.concat(images).slice(0, 10);
	}
}
