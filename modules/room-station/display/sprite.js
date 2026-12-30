// Same manifest as the desktop client. The display owns the canvas and its clock.
const frames = ["idle", "talk", "blink", "talkBlink"];
const poses = ["listening", "thinking", "retry"];
const moods = ["happy", "playful", "warm", "shy", "surprised", "sad", "angry", "sleepy", "focused"];
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function spriteFiles(manifest) {
  if (!object(manifest) || manifest.version !== 1 || !Object.hasOwn(manifest, "idle")) {
    throw new Error("PNG 形象需要 version 1 和 idle 待机图。");
  }
  const files = new Set(), names = new Set();
  const encoder = new TextEncoder();
  function add(name) {
    if (typeof name !== "string" || name.length > 128 || name !== name.trim() || encoder.encode(name).length > 255 ||
        name.startsWith(".") || !/\.png$/i.test(name) || /[\x00-\x1f\x7f\\/:*?"<>|#%]/.test(name) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9]) *\./i.test(name)) {
      throw new Error("PNG 形象只允许清单同一目录下的 PNG 文件名。");
    }
    if (files.has(name)) return;
    if (names.has(name.toLowerCase())) throw new Error("请勿使用只有大小写不同的 PNG 文件名。");
    names.add(name.toLowerCase());
    files.add(name);
  }
  for (const [key, value] of Object.entries(manifest)) {
    if (key === "version") continue;
    if (frames.includes(key) || poses.includes(key)) add(value);
    else if (key === "moods" && object(value)) {
      for (const [mood, group] of Object.entries(value)) {
        if (!moods.includes(mood) || !object(group)) throw new Error("PNG 形象情绪配置无效。");
        for (const [frame, name] of Object.entries(group)) {
          if (!frames.includes(frame)) throw new Error("PNG 形象表情帧配置无效。");
          add(name);
        }
      }
    } else throw new Error("PNG 形象包含未知字段。");
  }
  return [...files];
}

async function readPng(asset) {
  if (asset instanceof Blob) return asset;
  const response = await fetch(asset, { mode: "same-origin", redirect: "error", cache: "no-store" });
  if (!response.ok) throw new Error("找不到 PNG 形象图片。");
  return response.blob();
}

// WPF uses the original frame canvas. Chromium also applies PNG eXIf rotation
// with imageOrientation: "none", so omit just that chunk when decoding a frame.
// Other chunks, including colour profiles and compressed pixels, stay intact.
function originalCanvas(blob, bytes) {
  const parts = [];
  let start = 0;
  for (let pos = 8; pos + 12 <= bytes.byteLength;) {
    const end = pos + 12 + bytes.getUint32(pos);
    if (end > bytes.byteLength) throw new Error("PNG 形象图片数据不完整。");
    if (bytes.getUint32(pos + 4) === 0x65584966) { // eXIf
      parts.push(blob.slice(start, pos));
      start = end;
    }
    pos = end;
  }
  return start ? new Blob([...parts, blob.slice(start)], { type: "image/png" }) : blob;
}

export async function createSprite(manifest, resolveAsset) {
  const files = spriteFiles(manifest);
  const images = new Map();
  let width, height;
  function dispose() {
    for (const image of images.values()) image.close();
    images.clear();
  }
  try {
    for (const file of files) {
      const blob = await readPng(await resolveAsset(file));
      if (blob.size < 33 || blob.size > 16 * 1024 * 1024) throw new Error("PNG 图片为空、损坏或超过 16 MiB。");
      const head = new DataView(await blob.arrayBuffer());
      if (head.getUint32(0) !== 0x89504e47 || head.getUint32(4) !== 0x0d0a1a0a ||
          head.getUint32(8) !== 13 || head.getUint32(12) !== 0x49484452) throw new Error("形象文件需要为 PNG 图片。");
      width ??= head.getUint32(16);
      height ??= head.getUint32(20);
      if (!width || !height || width > 4096 || height > 4096 || width * height * files.length > 64_000_000 ||
          width !== head.getUint32(16) || height !== head.getUint32(20)) {
        throw new Error("PNG 形象应使用同尺寸的画布，单边最多 4096，整组最多 6400 万像素。");
      }
      const image = await createImageBitmap(originalCanvas(blob, head));
      images.set(file, image);
      if (image.width !== width || image.height !== height) throw new Error("请统一 PNG 图片方向。");
    }
  } catch (error) {
    dispose();
    throw error;
  }

  let talking = false;
  function draw(ctx, { x, y, width: w, height: h }, state, seconds) {
    const { phase, mood, preset } = state;
    const mouth = phase === "speaking" && Number.isFinite(state.mouth) ? Math.max(0, Math.min(1, state.mouth)) : 0;
    // Different open and close thresholds prevent chatter, but a pause closes immediately.
    talking = mouth > (talking ? .035 : .085);
    const face = phase === "speaking" && state.intensity !== 0 && moods.includes(mood) ? manifest.moods?.[mood] : null;
    const blink = [3.14, 8.55, 12.1].some(t => Math.abs(seconds % 16 - t) < .078);
    const pick = key => face?.[key] ?? manifest[key];
    const pose = poses.includes(phase) ? manifest[phase] ?? (phase === "retry" ? manifest.listening : null) : null;
    const frame = pose || (talking && blink && pick("talkBlink")) || (talking && pick("talk")) ||
      (blink && pick("blink")) || pick("idle");

    const strength = preset === "calm" ? .4 : preset === "lively" ? 1.35 : 1;
    const t = seconds * (preset === "lively" ? 1.22 : 1);
    const breathe = .5 + .5 * Math.sin(t * 1.65);
    const lift = (.009 * breathe + .012 * mouth + (phase === "listening" ? .012 : 0)) * strength;
    const tilt = (phase === "thinking" ? -.035 : phase === "retry" ? .052 :
      phase === "listening" ? .025 : .009 * Math.sin(t * 1.08)) * strength;
    const scale = Math.min(w / width, h / height) * .935;
    const zoom = (state.closeUp ? 1.9 : 1) * (1 + .005 * breathe * strength);
    const dw = width * scale * zoom, dh = height * scale * zoom;
    ctx.save();
    ctx.translate(x + w / 2, y + (h - height * scale) / 2 + dh / 2 - h * lift);
    ctx.rotate(tilt);
    ctx.drawImage(images.get(frame), -dw / 2, -dh / 2, dw, dh);
    ctx.restore();
    return { frame, mouth };
  }
  return { draw, dispose };
}
