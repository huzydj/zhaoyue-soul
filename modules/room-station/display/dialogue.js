const presetNames = ["natural", "lively", "calm"];
const moodExpressions = {
  happy: "微笑", warm: "微笑", focused: null,
  playful: "微笑", shy: "害羞", surprised: "惊讶", sad: "悲伤", angry: "生气", sleepy: "困倦说话",
};
const phases = ["idle", "listening", "retry", "thinking", "speaking"];
const idle = { phase: "idle", speaker: null, text: "" };

function cueFor(preset, phase, mood) {
  if (phase === "listening" && preset === "lively") return { tail: .3 };
  if (phase === "speaking") {
    const expression = mood ? moodExpressions[mood] : preset === "lively" ? "微笑" : null;
    if (preset === "calm") return { expression };
    if (mood === "playful" || mood === "happy") return { expression, tail: preset === "lively" ? .9 : .4 };
    if (preset === "lively" && !mood) return { expression, tail: .45 };
    return { expression };
  }
  return {};
}

// Most room replies fit on one card. Longer turns break at punctuation when possible.
function captionPages(text) {
  const chars = Array.from(text);
  const pages = [];
  let start = 0;
  while (start < chars.length) {
    let end = start, width = 0, boundary = start;
    while (end < chars.length && width < 56) {
      const ch = chars[end++];
      width += ch.codePointAt(0) <= 127 ? .55 : 1;
      if (width >= 24 && /[。！？；，、.!?;,\s]/u.test(ch)) boundary = end;
    }
    if (end < chars.length && boundary > start) end = boundary;
    pages.push(chars.slice(start, end).join("").trim());
    start = end;
  }
  return pages.filter(Boolean);
}

export function roomDialogue({ assistantName, perform, releaseMouth, report }) {
  const controls = document.querySelector(".room-controls");
  const presetInput = document.querySelector("#preset");
  const subtitleInput = document.querySelector("#subtitles");
  const caption = document.querySelector("#caption");
  const speakerLabel = document.querySelector("#caption-speaker");
  const captionText = document.querySelector("#caption-text");
  const controlled = new URLSearchParams(location.search).has("control");
  let preset = "natural", subtitles = true, current = idle;
  let pages = [], page = 0;
  let pageTimer, lingerTimer, leaseTimer;

  function renderPage(keepTimer = false) {
    if (!keepTimer) {
      clearTimeout(pageTimer);
      pageTimer = undefined;
    }
    caption.hidden = !subtitles || !pages.length;
    captionText.textContent = caption.hidden ? "" : pages[page];
    caption.scrollTop = 0;
    if (!pageTimer && !caption.hidden && page < pages.length - 1) {
      pageTimer = setTimeout(() => { page++; renderPage(); }, Math.min(8000, 1300 + pages[page].length * 110));
    }
  }
  function showCaption(speaker, text, extending = false) {
    clearTimeout(lingerTimer);
    pages = speaker ? captionPages(text) : [];
    page = extending ? Math.min(page, Math.max(0, pages.length - 1)) : 0;
    caption.dataset.speaker = speaker ?? "";
    speakerLabel.textContent = speaker === "user" ? "你" : speaker === "assistant" ? assistantName : "";
    renderPage(extending);
  }
  function reset() {
    clearTimeout(leaseTimer);
    showCaption(null, "");
    if (current.phase !== "idle") perform({});
    releaseMouth();
    current = idle;
  }
  function setDialogue(next) {
    if (!next || !phases.includes(next.phase) || ![null, "user", "assistant"].includes(next.speaker)
        || typeof next.text !== "string" || Array.from(next.text).length > 500
        || Boolean(next.speaker) !== Boolean(next.text.trim())
        || (next.mood !== undefined && (next.speaker !== "assistant" || !Object.hasOwn(moodExpressions, next.mood)))) {
      throw new TypeError("无效的对话阶段、字幕或语气");
    }
    const old = current;
    current = { phase: next.phase, speaker: next.speaker, text: next.text, mood: next.mood };
    if (old.phase === "speaking" && !["speaking", "idle"].includes(current.phase)) releaseMouth();
    clearTimeout(leaseTimer);
    if (current.phase !== "idle") leaseTimer = setTimeout(reset, 15000);
    if (old.phase !== current.phase || old.mood !== current.mood) {
      perform(cueFor(preset, current.phase, current.mood));
    }
    if (current.phase === "idle") {
      const finalCaption = current.speaker === "assistant" && !!current.text;
      if (finalCaption && (old.speaker !== current.speaker || old.text !== current.text)) {
        showCaption(current.speaker, current.text);
      }
      if (old.phase !== "idle" || (finalCaption && old.text !== current.text)) {
        releaseMouth();
        lingerTimer = setTimeout(() => showCaption(null, ""), 4200);
      }
    } else if (old.phase === "idle" || old.speaker !== current.speaker || old.text !== current.text
               || (current.phase === "speaking" && old.phase !== "speaking")) {
      showCaption(current.speaker, current.text,
        old.phase !== "idle" && old.speaker === current.speaker && current.text.startsWith(old.text));
    }
  }
  function saveLocal(name, value) {
    if (!controlled) {
      try { localStorage.setItem("zhaoyue." + name, value); } catch { /* Storage is optional. */ }
    }
  }
  function setPreset(value) {
    if (!presetNames.includes(value)) throw new RangeError("未知演出预设");
    presetInput.value = value;
    if (preset !== value) {
      preset = value;
      if (current.phase !== "idle") perform(cueFor(preset, current.phase, current.mood));
    }
    saveLocal("preset", value);
  }
  function setSubtitles(value) {
    if (typeof value !== "boolean") throw new TypeError("字幕开关须为布尔值");
    subtitleInput.checked = value;
    if (subtitles !== value) {
      subtitles = value;
      renderPage();
    }
    saveLocal("subtitles", String(value));
  }
  async function choose(action, value, input, apply) {
    if (!controlled) return apply(value);
    input.disabled = true;
    try {
      const response = await fetch("./command", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({action, value}), signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw new Error(`显示设置保存失败（HTTP ${response.status}）`);
    } catch (error) {
      presetInput.value = preset;
      subtitleInput.checked = subtitles;
      report(error);
    } finally {
      input.disabled = false;
    }
  }
  if (!controlled) {
    try {
      const saved = localStorage.getItem("zhaoyue.preset");
      if (presetNames.includes(saved)) setPreset(saved);
      setSubtitles(localStorage.getItem("zhaoyue.subtitles") !== "false");
    } catch { /* Static previews also work with storage disabled. */ }
  }
  presetInput.onchange = () => choose("preset", presetInput.value, presetInput, setPreset);
  subtitleInput.onchange = () => choose("subtitles", subtitleInput.checked, subtitleInput, setSubtitles);
  controls.hidden = false;
  return {
    setDialogue, setPreset, setSubtitles, reset,
    get phase() { return current.phase; },
    get preset() { return preset; },
    get mood() { return current.mood; },
    get preparing() { return current.phase === "thinking" && current.speaker === "assistant"; },
  };
}
