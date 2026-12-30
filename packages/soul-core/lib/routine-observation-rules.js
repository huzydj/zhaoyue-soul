// Observation only. The caller verifies a single speaker and conversation,
// applies time windows and owns all state. Nothing here grants permission to act.
const reported = /["“”‘’「」『』]|【(?:引用|转发|回复)|(?:朋友|同事|同学|室友|老师|老板|别人|有人|爸妈|妈妈?|爸爸?|他|她|人家|群里|视频里|书里|小说里).{0,8}(?:说|讲|发|问|写|留言|喊|提到|让我)|(?:转述|举例|比如|假设|如果|要是|引用|听说|听到|翻译|复述|朗读|台词|原话|这句话|什么意思)|(?:你|我|他们)说过|(?:^|[,。!;\n])(?:我|你)?(?:刚才|之前|昨天)?(?:说|问|写)(?:了|的是)?[,:。\n]/;
const hardRequest = /提醒我|叫醒我|喊我起床|(?:点|分钟后|小时后|明早|到时).{0,8}(?:提醒|叫我|喊我)|(?:设|定|建|改|删|取消|关掉|查|推迟|提前).{0,10}(?:闹钟|提醒|日程|刚才那条|上一条)|(?:提醒|闹钟|日程).{0,12}(?:改|删|取消|设置|几点|推迟|提前)|改(?:成|到).{0,6}(?:点|分钟|小时|:\d)/;
const distress = /难受|不舒服|疼|头痛|委屈|伤心|难过|想哭|心烦|焦虑|崩溃|生气|受气|压力|好烦|烦死|烦透|失眠|睡不着|害怕|心情不好|难熬|先听我说|想倾诉/;
const busy = /报错|调试|堆栈|接口|驱动|固件|电路|编译|代码|程序|服务端|服务器|脚本|配置|架构|日志|系统|故障|这个问题|https?:\/\/|`|\b(?:bug|api|error|sql|git|python)\b|开会|赶(?:作业|报告|进度|项目|工)|还(?:得|要)(?:写|做|工作|加班|继续|上课)|(?:还在|正在|正|先|继续)(?:忙|工作|加班|学习|复习|写作业|备考|打游戏)|别打断|还想(?:说|聊|听)|还没(?:说|讲|做|写)完|陪我聊|等我忙完再说/i;
const travel = /夜班|通宵|倒班|倒时差|晚归|没(?:有)?(?:到家|回家)|刚(?:刚)?(?:到家|回到家|下班)|(?:回家|还在|正在)路上|在(?:外面|外边|车站|车上|地铁|公交|机场|高铁)|末班车|等(?:车|地铁|公交|出租)|开车|赶路|出差|还在外|刚到宿舍/;
const washing = /洗漱|刷牙|洗脸|洗澡|冲澡/;
const question = /\?|(?:吗|么|怎么|为什么|啥|哪天|周几|星期几|几点|多少|如何|是不是|要不要|能不能|可不可以|有没有|该不该|你觉得)/;
const historical = /昨(?:天|晚|早)|上次|那天|前天|以前|那时候|当时|之前|去年/;
const correction = /不对|说错|打错|听错|改口|搞错|其实不是|不是这个意思|更正|撤回/;
const rest = /想休息|让我休息|先休息|歇(?:一|会|下)|缓一缓|喘口气|不想动弹/;

// Deliberately match a whole first-person clause. An alarm, greeting, outfit
// comment or mention of a bed alone is not evidence that someone wants company.
const wakeCue = /^(?:我人?|人)?(?:现在|今天)?(?:真的|实在|又)?(?:还|仍然|一直)?(?:在(?:被窝|床上)(?:里|里面)?(?:躺着|赖着|起不来|不想动)?|(?:黏|粘|赖|瘫)在(?:床上|被窝里?)|赖床中?|(?:就是)?不想起(?:床|来)?|起不来床?|没(?:有)?起床|没起|想赖(?:一会儿?|会儿?)床)(?:呢|啊|呀|了|啦|哦)*$/;
const alarm = /^(?:完了)?(?:我的?)?闹钟(?:都|又|已经)?响(?:过|了)?(?:好几|[一二两三四五六七八九十几\d]+)(?:次|遍|回)了?/;
const wakeDone = /^(?:我人?|人)?(?:现在|今天)?(?:已经|刚刚|刚|早就|都)?(?:起了|起来了|起床了|出门了|到公司了|在找袜子|离开被窝了)[呢啊呀啦哦]*$/;
const eveningCue = /^(?:我)?(?:现在|今天)?(?:准备(?:关电脑|收工|收摊|睡觉)|(?:先|打算)?(?:收工|收摊)|关电脑|(?:真的|有点|有点儿|好|太|真|很|好像有点)?困(?:死)?|眼睛(?:都|快|已经)?睁不开|想睡觉)(?:了|呢|啊|呀|啦|哦)*$/;
const eveningDone = /^(?:我)?(?:现在)?(?:已经|刚刚|刚)?(?:晚安|睡了|上床了|躺下了|去睡了|去睡觉了|洗漱完了?|洗完澡了|刷完牙了)[呢啊呀啦哦]*$/;
const neutral = /^(?:好|嗯+|啊+|哎+|唉+|完了|早呀?|早安|晚上好|今天|现在|那个故事还剩半截|故事(?:还有|还剩)一半|今天就到这(?:里)?吧?|(?:我)?(?:就|只|还)?(?:有|剩|剩下)[一二三四五六七八九十几两\d]+分钟了?)$/;

// A return is only a signal to check a previously invited plan in this chat.
// In particular, a personal intention to study does not invite a follow-up.
const study = /第[一二三四五六七八九十百零两\d]+(?:章|题|课|节|单元|页)|(?:这|那)(?:一)?(?:章|道题|节课)|单词|英语|数学|高数|课文|错题|习题|复习题|作业|背书|学习计划/;
// Require one coherent request even if punctuation splits it into messages.
// “明天问我午饭，第三章还没看” has a date, an invitation and a topic,
// but they belong to different activities.
const inviteTime = /(?:(?:明天|明早|明晚)?等我(?:回来|回去|忙完|有空|空下来)(?:以后|后)?|我?回来(?:后|以后|时|的时候|(?=再))|下次|明天|明早|明晚)/;
const inviteAction = /(?:(?:请|麻烦)?你?(?:再|接着|继续)?(?:问问?我|考考?我|陪我(?:学习?|看|读|复习|背|聊)|跟我(?:讲|聊|复习))|你(?:再|接着|继续)?(?:问问?|考考?)|你?(?:再|接着|继续)(?:跟你|和你)?(?:聊|讲|讨论)|(?:咱们?|我们|一起|帮我)(?:再|接着|继续)?(?:看|学习?|读|复习|背|聊|讲))(?:一下)?/;
const topic = `(?:${study.source})(?:${study.source})?(?:的?(?:内容|进度|重点|题目))?`;
const when = inviteTime.source, how = inviteAction.source;
const invitation = new RegExp(`^(?:${when}(?:${how}${topic}|${topic}${how})|${topic}(?:我?还没(?:学|看|写|读)完)?${when}${how})(?:吧|啊|哦|呀|啦)?$`);
const returnCue = /^(?:我)?(?:(?:刚刚?|终于|现在|又)?(?:回来|忙完|有空|空下来|闲下来)[了啦咯呀啊呢]+|刚刚?(?:回来|忙完|空下来|闲下来))$|^(?:咱们?|我们|你)?(?:接着|继续)(?:说|聊|讲|学|看|复习)(?:吧|呀|啦|了)?$/;
const planDone = /(?:学|看|背|做|写|读|复习|讲|聊|考)完(?:了|啦)?|已经(?:学会|搞懂|弄懂|完成)了/;
const planCancel = /(?:别|不用|不要|不必|不想|先不|不再)(?:再|继续|接着)?(?:提|问|考|讲|聊|看|读|复习|学|背)|取消(?:学习|复习)计划|不学了|不复习了|别考我了/;
const decline = /^(?:好啦?|好了|行了|知道了|我知道了)?(?:今天早上|今天晚上|今晚|今夜|今早|今天|这次|这回|以后|今后|早上|晚上)?(?:你|请你?)?(?:先|都)?(?:请勿|别|不用|不要|不必)(?:再)?(?:催|叫|提醒|管|提)(?:我)?(?:起床|早起|睡觉|睡不睡|收尾|洗漱)?[啦了吧哦啊]*$/;
const resume = /^(?:以后)?(?:恢复|重新开启|重新打开)(?:早上|晚间|晚上)?(?:起床|收尾|睡觉)(?:的)?提醒[啦了吧哦]*$/;

function evidence(parts, cue, done) {
	let result = 'none';
	for (const part of parts) {
		if (done.test(part)) result = 'done';
		else if (cue.test(part)) result = result === 'done' ? 'hold' : 'cue';
	}
	return result;
}

function studyPlan(parts, joined) {
	const learning = study.test(joined);
	if (/(?:他|她|同学|同事|朋友|老师|自己|独自)/.test(joined)) return 'none';
	if (parts.some(s => question.test(s) && study.test(s))) return 'hold';
	if ((learning && planCancel.test(joined)) || /^(?:不学了|不复习了|别考我了|取消学习计划)$/.test(joined) ||
		(learning && inviteTime.test(joined) && inviteAction.test(joined) && /算了|不用了|改天吧/.test(joined))) return 'cancel';
	if (parts.some(s => study.test(s) && planDone.test(s) && !/没|不|等我|明天|明早|明晚/.test(s) && !historical.test(s))) return 'done';
	if (invitation.test(joined)) return /明天|明早|明晚/.test(joined) ? 'tomorrow' : 'invite';
	return parts.some(s => returnCue.test(s)) ? 'return' : 'none';
}

/** Pure observation of one ordered, same-source batch. Results contain no text. */
export function classifyObservation(text, persona = '') {
	const result = { wake: 'none', evening: 'none', plan: 'none', block: 'none' };
	if (typeof text !== 'string' || !text.trim()) return result;
	if (text.length > 4000) return { ...result, block: 'ambiguous' };
	const speech = text.normalize('NFKC').replace(/[ \t\r\u3000]+/g, '');
	if (reported.test(speech)) return { ...result, block: 'reported' };
	const name = String(persona ?? '').normalize('NFKC').replace(/[ \t]+/g, '');
	const spoken = [...name].length >= 2 && speech.startsWith(name) ? speech.slice(name.length) : speech;
	const parts = spoken.match(/[^,。.!?;、…\n]+\??/g) ?? [];
	const controls = parts.filter(s => decline.test(s) || resume.test(s));
	const facts = parts.filter(s => !controls.includes(s));
	const joined = facts.join('');
	const claims = facts.filter(s => !question.test(s) && !historical.test(s) && !/明天|明早|明晚|后天/.test(s));
	const corrected = claims.findLastIndex(s => correction.test(s));
	const current = claims.slice(corrected + 1);
	const wake = evidence(current.map(s => s.replace(alarm, '')), wakeCue, wakeDone);
	const closing = evidence(current, eveningCue, eveningDone);
	const evening = wake === 'cue' && closing === 'cue' && !/收工|关电脑|睡觉/.test(joined) ? 'none' : closing;
	const plan = studyPlan(facts, joined);
	const onRoad = travel.test(joined);
	const washingNow = washing.test(joined);
	const wakeTopic = wake !== 'none' || /起床|早起|赖床|被窝/.test(joined);
	const eveningTopic = evening !== 'none' || /晚安|睡觉|收工|关电脑|好困|困了/.test(joined);

	// Only a refusal with an unambiguous object may change a specific routine.
	// Generic "别催了" is left to the caller with the current occurrence.
	let refused = plan === 'cancel';
	for (const s of controls) {
		const stop = decline.test(s);
		const morning = /起床|早起|今早|早上/.test(s);
		const night = /睡|收尾|洗漱|今晚|今夜|晚上/.test(s);
		const target = morning !== night ? morning ? 'wake' : 'evening'
			: wakeTopic !== eveningTopic ? wakeTopic ? 'wake' : 'evening' : null;
		if (stop) refused = true;
		if (!target) continue;
		if (stop && /以后|今后/.test(s)) result[target] = 'disable';
		else if (stop && result[target] !== 'disable') result[target] = 'mute';
		else if (!stop && result[target] === 'none') result[target] = 'resume';
	}

	const mixed = facts.some(s => !neutral.test(s) && !wakeCue.test(s.replace(alarm, '')) &&
		!wakeDone.test(s) && !eveningCue.test(s) && !eveningDone.test(s) && !returnCue.test(s) &&
		!(alarm.test(s) && !s.replace(alarm, '')));
	const competing = [wake === 'cue', evening === 'cue', plan === 'return' || plan === 'invite' || plan === 'tomorrow'].filter(Boolean).length > 1;
	if (refused) result.block = 'decline';
	else if (hardRequest.test(joined)) result.block = 'hard';
	else if (distress.test(joined)) result.block = 'distress';
	// "下次我们继续复习英语" describes the future. The invitation grammar
	// consumes the entire utterance, so it cannot hide a separate active task.
	else if ((busy.test(joined) && plan !== 'invite' && plan !== 'tomorrow') || rest.test(joined)) result.block = 'busy';
	else if (onRoad) result.block = 'travel';
	else if (washingNow) result.block = 'wash';
	else if (corrected >= 0 || question.test(joined) || historical.test(joined) || competing ||
		wake === 'hold' || evening === 'hold' || /后天|下周|下星期|下个月/.test(joined) ||
		(mixed && (wake === 'cue' || evening === 'cue' || plan === 'return'))) result.block = 'ambiguous';
	const blocked = result.block !== 'none' || controls.length > 0;
	if (result.wake === 'none') {
		if (wake === 'done' && !/夜班|通宵|倒班/.test(joined)) result.wake = 'done';
		else if (blocked && (wakeTopic || wake === 'done')) result.wake = 'hold';
		else result.wake = wake;
	}
	if (result.evening === 'none') {
		if (evening === 'done') result.evening = 'done';
		else if (blocked && (eveningTopic || washingNow || onRoad)) result.evening = 'hold';
		else result.evening = evening;
	}
	if (plan === 'cancel' || plan === 'done') result.plan = plan;
	else if (plan !== 'none') result.plan = blocked ? 'hold' : plan;
	return result;
}
