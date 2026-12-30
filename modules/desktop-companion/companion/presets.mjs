// Older Windows clients sent button labels without a source marker.
const legacyPresets = new Set([
  '你刚才注意到什么有意思的了？跟我聊聊呗。',
  '这里是什么？',
  '仔细看看现在这幅画面，有哪些容易错过的细节？',
]);

export function isPresetPrompt(request) {
  const source = request?.inputSource ?? request?.source;
  if (request?.fromPreset === true || source === 'preset') return true;
  if (request?.fromPreset === false || source === 'manual' || source === 'voice') return false;
  return typeof request?.userText === 'string' && legacyPresets.has(request.userText.trim());
}
