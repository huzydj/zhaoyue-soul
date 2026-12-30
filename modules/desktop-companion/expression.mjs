import { voiceScript } from '@zhaoyue-soul/core/voice';

// Client presentation only. Keep the original emotion/gesture vocabulary for
// older clients. Never send asset names, parameter IDs or model-generated code.
const directions = [
  [/^(开心|欢快|开心轻快|兴奋|轻快)$/u, 'happy', 'cheer', .9, 'happy'],
  [/^惊喜$/u, 'surprised', 'cheer', .9, 'happy'],
  [/^(俏皮|调皮|得意|轻笑|轻声带笑|俏皮带笑|打趣|坏笑|卖萌)$/u, 'playful', 'amused', .7, 'happy'],
  [/^(温柔|轻声温柔|轻柔|温和)$/u, 'warm', 'amused', .4, 'happy'],
  [/^(害羞|羞涩|腼腆|撒娇)$/u, 'shy', 'amused', .5, 'shy'],
  [/^(好奇|好奇轻扬|惊讶|吃惊)$/u, 'surprised', 'curious', .7, 'ears'],
  [/^(担心|关切轻柔|心疼|难过|伤心|悲伤|低落|叹气)$/u, 'sad', 'worried', .5, 'curious'],
  [/^(生气|恼怒|气恼|愤怒)$/u, 'angry', 'focused', .7, 'thinking'],
  [/^(困倦|困了|犯困|睡意朦胧|轻声带点困意)$/u, 'sleepy', 'sleepy', .5, 'sleep'],
  [/^(认真|专注|思考|认真专注)$/u, 'focused', 'focused', .6, 'thinking'],
];

// Only project a completed assistant reply, never a draft, user or tool input.
// The original text remains the source of truth for receipts and synthesis.
export function desktopExpression(answer, { explicitOnly = false } = {}) {
  if (typeof answer !== 'string' || answer.length > 512) return;
  const raw = answer.trim().replace(/^\[语音\]\s*/u, '');
  const { text, instruction, spans } = voiceScript(raw);
  if (!text || /[\r\n`<>【】\[\]{}]|~~~|https?:\/\/|^["'“‘「『]/iu.test(text)) return;
  if (/<\/?cot\b/iu.test(raw) && !spans) return;
  const cue = instruction || spans?.[0]?.cue;
  if (cue) {
    for (const word of cue.split(/[,，、;；\s]+/u)) {
      const match = directions.find(([pattern]) => pattern.test(word));
      if (match) {
        const [, mood, emotion, intensity, gesture] = match;
        return { emotion, intensity, gesture, mood };
      }
    }
    return;
  }
  if (explicitOnly) return;
  // Without a voice direction, retain only the previous narrow phrase fallback.
  const first = text.split(/[，,。！!～~…]/u, 1)[0].trim();
  if (/^(好耶|太棒了|太好[了啦]|恭喜你|赢啦)$/u.test(first)) return { emotion: 'cheer', intensity: 0.8, gesture: 'happy' };
  if (/^(哈{2,}|嘿嘿|噗嗤|笑死我了)$/u.test(first)) return { emotion: 'amused', intensity: 0.7, gesture: 'happy' };
  if (/^(欢迎回来|早安|早上好)$/u.test(first)) return { emotion: 'cheer', intensity: 0.5, gesture: 'ears' };
  if (/^(晚安[呀啦]?|做个好梦)$/u.test(first)) return { emotion: 'sleepy', intensity: 0.5, gesture: 'sleep' };
  if (/^(别怕|别难过|抱抱你|我有点担心你)$/u.test(first)) return { emotion: 'worried', intensity: 0.5, gesture: 'curious' };
}
