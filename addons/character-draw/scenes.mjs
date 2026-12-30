// Creative hints go to the writer in brief, never into a concise image request.
const tips = {
	daily: '抓住一个自然的瞬间。',
	morning: '让一个小动作传递早安的心情。',
	cinematic: '选一个有故事感的镜头。',
	wallpaper: '为图标留白，主体避开边缘。',
	sketchbook: '选一种手绘媒介，想写的短句放入 text。',
	comic: '按左上、右上、左下、右下分四行写起承转合，连续剧情保持造型一致。',
	sticker: '分四行写不同表情和动作，Q 版比例优先，不套用写实体型。',
	design: '重点写服设结构、色彩与标志细节，保持各视图一致。',
};

export function creativeDirection(cfg, scene) {
	const guide = cfg.creativeGuide;
	const notes = Object.entries({ aesthetic: '审美', outfit: '造型', composition: '构图', avoid: '避开' })
		.flatMap(([key, label]) => guide?.[key] ? [label + '：' + guide[key]] : []);
	if (cfg.promptMode === 'concise') {
		notes.unshift('用一两句写清在哪里、做什么、什么神情。按需选一个视角或光源，不堆画质词。服装只写在 outfit，画内字写在 text。不照抄指导。');
		notes.push(scenes[scene].label + '：' + (cfg.scenes?.[scene]?.style || tips[scene]));
	}
	return notes;
}

const single = 'One unified full-bleed scene. No character sheet, duplicate views, split panels or studio backdrop.';
const grid = ['top left', 'top right', 'bottom left', 'bottom right'];
export const scenes = {
	daily: {
		label: '日常抓拍', layout: single,
		direction: 'A candid moment seen from a companion’s eye level. Natural 50mm perspective, a relaxed mid-action pose, expressive eyes, soft directional light, airy colors and a gently blurred lived-in background.',
	},
	morning: {
		label: '早安', layout: single,
		direction: 'A quiet morning close to the viewer. Catch a small spontaneous gesture in soft window light, cool shadows and fresh, luminous colors. Leave breathing room around the face.',
	},
	wallpaper: {
		label: '壁纸', layout: single,
		direction: 'Wallpaper composition with uncluttered negative space for icons, an off-center focal point and layered depth. Keep face and important details clear of the edges.',
	},
	cinematic: {
		label: '氛围插画', aspect: 'landscape', layout: single,
		direction: 'A cinematic 35mm environmental shot with foreground framing and atmospheric depth. Use one motivated light source, delicate rim light on hair, restrained contrast and a clear silhouette.',
	},
	sketchbook: {
		label: '手账', aspect: 'page', layout: 'Overhead view of one open sketchbook. Fill the frame with a cream paper page. No reference sheet layout.',
		direction: 'Redraw as a handmade diary illustration. Soft colored-pencil outlines, pale watercolor washes and subtle paper texture. A pencil at the margin suggests scale. Keep the drawing and note clear.',
		lettering: 'handwritten note on the page, beside the drawing in large neat pencil strokes',
	},
	comic: {
		label: '四格漫画', layout: 'Exactly four panels in a clean 2x2 grid with white gutters. Read top left, top right, bottom left, bottom right.',
		direction: 'Tell one short story: setup, action, surprise, payoff. Change the pose, expression and framing with each beat. Keep identity, location, outfit and props consistent unless the story changes them.',
		lettering: 'speech bubbles near the speaker, clear of faces, one line per panel in reading order',
	},
	sticker: {
		label: '贴纸', aspect: 'square', layout: 'Four separate two-head-tall chibi stickers in a 2x2 arrangement on a plain white background. Leave clear white gutters along both center lines. Equal margins, neat white die-cut borders, no grid lines, no overlap.',
		direction: 'Use four distinct exaggerated poses and readable expressions, bold clean silhouettes and simple flat colors. Keep signature accessories on the correct side. Fit each entire sticker and its caption inside its own quadrant.',
		lettering: 'short sticker captions in reading order, one bold caption inside each sticker border',
	},
	design: {
		label: '设定图', aspect: 'landscape', layout: 'Character design sheet on a clean light background. Equal-height front and back full-body views on the left, arms relaxed, feet visible.',
		direction: 'On the right, three expressive bust portraits above a small accessory detail. Use even light and consistent proportions, clothing construction and colors across views.',
	},
};

export function scenePrompt(cfg, scene, { hasRef, multi, prompt, text, outfit }) {
	const spec = scenes[scene];
	const wording = String(text ?? '').trim();
	const clothes = String(outfit ?? '').trim();
	const four = scene === 'comic' || scene === 'sticker';
	const beats = prompt.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
	const captions = wording.split(/\r?\n/);
	const paired = four && beats.length === 4 && captions.length === 4;
	const idea = four && beats.length === 4
		? beats.map((beat, i) => grid[i] + ': ' + beat + (paired ? ' — ' + JSON.stringify(captions[i]) : '')).join('\n')
		: prompt;
	const lettering = wording
		? 'Render only the quoted text in Simplified Chinese as ' + (spec.lettering || 'a legible caption away from the face') +
			(paired ? '.' : ', preserving line order: ' + captions.map(line => JSON.stringify(line)).join(' / ') + '.') +
			' No other text or watermark.'
		: 'No text or watermark.';
	if (cfg.promptMode === 'concise') {
		const layout =
			scene === 'design' ? 'Character sheet: front and back full-body views, expressions and accessory details.' :
			scene === 'sketchbook' ? 'One illustrated sketchbook page.' : spec.layout;
		return [
			layout,
			hasRef && 'Keep identity from Reference 1, ignore its layout.',
			cfg.characterFeatures,
			multi && 'Use other references for requested details only.',
			idea,
			clothes && 'Outfit: ' + clothes,
			lettering,
		].filter(Boolean).join('\n');
	}
	return [
		spec.layout,
		hasRef && 'Keep the identity and signature features from Reference 1. Ignore its original layout.',
		hasRef && cfg.characterFeatures,
		multi && 'Use additional references only for requested outfit, pose, accessories or scenery.',
		clothes ? 'Follow these outfit instructions exactly: ' + clothes :
			hasRef && 'Use the outfit in the scene or clothing reference if specified. Otherwise choose clothing natural for the activity.',
		'Visual defaults unless the scene specifies otherwise: ' + (cfg.scenes?.[scene]?.style || spec.direction),
		idea,
		lettering,
	].filter(Boolean).join('\n');
}

const feelings = [
	[/晚安|瞌睡|困了|睡觉/, ['晚安', '困了', '睡觉']],
	[/委屈|呜呜|难过|哭哭|流泪/, ['委屈', '难过', '哭哭']],
	[/生气|鼓脸|气鼓鼓|^哼[！!]*$/, ['生气', '不满', '傲娇']],
	[/好耶|兴奋|开心|欢呼|撒花/, ['开心', '兴奋', '庆祝']],
	[/早安|早呀|早上好/, ['早安', '打招呼']],
	[/抱抱|拥抱/, ['抱抱', '安慰']],
	[/谢谢|感谢/, ['谢谢', '感谢']],
	[/哈哈|大笑|笑死/, ['好笑', '哈哈']],
	[/点头|收到|好的/, ['收到', '同意']],
];

export function stickerLabels(prompt, text) {
	const four = value => {
		const lines = String(value ?? '').trim().split(/\r?\n/).map(s => s.trim());
		return lines.length === 4 && lines.every(Boolean) ? lines : [];
	};
	const beats = four(prompt), captions = four(text);
	return grid.map((_, i) => {
		const words = [captions[i], beats[i]].filter(Boolean);
		const short = words.map(w => Array.from(w.replace(/[^\p{L}\p{N}]/gu, '')).slice(0, 8).join('')).filter(Boolean);
		const tags = words.map(w => feelings.find(([re]) => re.test(w))?.[1]).find(Boolean) ?? [];
		return { name: '自绘-' + (short[0] || (i + 1)), summary: words.join(' '),
			tags: [...new Set([...short, ...tags, '自绘'])] };
	});
}
