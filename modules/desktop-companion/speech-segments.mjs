// A local Qwen request allows at most 600 generated tokens. Keep each spoken
// piece within the current sampler's 60-character budget.
export const segmentLimit = config => Math.min(config.maxChars, 60);

const sentenceEnd = /[。！？!?；;]/u;
const clauseEnd = /[，、,:：\s]/u;
const closingQuote = /[”」』’）)]/u;

export function* splitSpeech(text, limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('invalid speech segment length');
  const chars = Array.from(text);
  for (let start = 0; start < chars.length;) {
    let end = Math.min(start + limit, chars.length);
    if (end < chars.length) {
      let sentence = 0, clause = 0;
      for (let cut = start + 1; cut <= end; cut++) {
        const previous = chars[cut - 1];
        if (sentenceEnd.test(previous) || previous === '.' && /^\s$/u.test(chars[cut])) {
          sentence = cut;
        } else if (closingQuote.test(previous) && sentence && sentence === cut - 1) {
          sentence = cut;
        } else if (clauseEnd.test(previous)) {
          clause = cut;
        }
      }
      end = sentence || (clause >= start + Math.ceil(limit / 3) ? clause : end);
    }
    const segment = chars.slice(start, end).join('').trim();
    if (segment) yield segment;
    start = end;
  }
}
