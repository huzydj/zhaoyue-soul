import assert from "node:assert/strict";
import test from "node:test";
import { createSprite, spriteFiles } from "./sprite.js";

const basic = { version: 1, idle: "待 机.png" };
const full = {
  ...basic, talk: "talk.png", blink: "eyes.png", talkBlink: "both.png",
  listening: "listen.png", thinking: "think.png", retry: "retry.png",
  moods: { shy: { idle: "shy.png", talk: "shy-open.png", blink: "eyes.png" } },
};
const view = { x: 6, y: 15, width: 480, height: 640 };

// The header exercises the limits before the mocked decoder is called.
function header(width = 48, height = 64) {
  const data = Buffer.alloc(33);
  data.write("89504e470d0a1a0a0000000d49484452", "hex");
  data.writeUInt32BE(width, 16);
  data.writeUInt32BE(height, 20);
  return new Blob([data], { type: "image/png" });
}

function globals(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => previous ? Object.defineProperty(globalThis, name, previous) : delete globalThis[name]);
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
}

function screen(t) {
  const decoded = [], closed = [];
  globals(t, {
    createImageBitmap: async blob => {
      const id = decoded.push(blob);
      return { width: 48, height: 64, id, close: () => closed.push(id) };
    },
  });
  const ctx = {
    clearRect() {}, save() { this.saved = true; }, restore() { this.saved = false; },
    translate(x, y) { this.x = x; this.y = y; }, rotate(angle) { this.angle = angle; },
    drawImage(image, x, y, w, h) { assert.ok(this.saved); this.id = image.id; this.width = w; this.height = h; },
  };
  return { decoded, closed, ctx };
}

test("only named, same-directory PNG assets are resolved, once per file", async t => {
  const { decoded, closed } = screen(t);
  const names = [];
  const sprite = await createSprite(full, async file => { names.push(file); return header(); });
  assert.deepEqual(names, spriteFiles(full));
  assert.equal(names.length, 9);
  assert.equal(names.length, decoded.length);
  sprite.dispose();
  sprite.dispose();
  assert.equal(closed.length, decoded.length);
  for (const name of ["", "file.png ", "../a.png", "./a.png", "a/b.png", "a\\b.png", "C:a.png", "COM1.png",
    "待 机.PNG", "图".repeat(84) + ".png",
    "a?.png", "a#.png", "a%.png", "a\0.png", "a.jpg", "https://host/a.png", "a.png.js", null, [], "a".repeat(125) + ".png"]) {
    assert.throws(() => spriteFiles({ ...basic, talk: name }), /文件名/);
  }
  for (const bad of [null, [], { idle: "a.png" }, { version: 1 }, { ...basic, version: "1" },
    { ...basic, unknown: "a.png" }, { ...basic, moods: { unknown: {} } },
    { ...basic, moods: { sad: { step: "a.png" } } }, { ...basic, moods: { shy: { talk: "../a.png" } } }]) {
    await assert.rejects(createSprite(bad, () => { throw new Error("unexpected resource request"); }), /PNG/);
  }
});

test("the decoder sees the authored PNG canvas without eXIf rotation, preserving other chunks", async t => {
  const { decoded } = screen(t);
  const chunk = (type, payload) => {
    const bytes = Buffer.from(payload);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return new Blob([length, type, bytes, Buffer.alloc(4)]);
  };
  const pixels = chunk("IDAT", "test eXIf in pixels"), end = chunk("IEND", "");
  const original = new Blob([header(), pixels, end]);
  const tagged = new Blob([header(), chunk("eXIf", "rotation"), pixels, end]);
  const sprite = await createSprite(basic, () => tagged);
  assert.deepEqual(await decoded[0].arrayBuffer(), await original.arrayBuffer());
  sprite.dispose();
});

test("only idle is required, with breathing, close-up and state-dependent motion", async t => {
  const { ctx } = screen(t);
  const sprite = await createSprite(basic, () => header());
  const draw = (state, time) => sprite.draw(ctx, view, state, time);
  assert.equal(draw({}, 0).frame, basic.idle);
  assert.equal(ctx.x, 246);
  const start = ctx.y, width = ctx.width;
  assert.equal(draw({ phase: "idle" }, 1).mouth, 0);
  assert.notEqual(ctx.y, start);
  assert.equal(ctx.width / ctx.height, .75);
  draw({ phase: "thinking", preset: "calm" }, 0);
  const angle = Math.abs(ctx.angle);
  draw({ phase: "thinking", preset: "lively" }, 0);
  assert.ok(Math.abs(ctx.angle) > angle);
  for (const phase of ["listening", "thinking", "speaking", "retry"]) {
    assert.equal(draw({ phase, mood: "angry", mouth: .5 }, 3.14).frame, basic.idle);
  }
  draw({ closeUp: true }, 0);
  assert.ok(ctx.width > 1.8 * width);
  assert.ok(!ctx.saved);
});

test("moods, blink combinations, input level hysteresis and pause use the current scene", async t => {
  const { ctx } = screen(t);
  const sprite = await createSprite(full, () => header());
  const draw = (state, at = 0) => sprite.draw(ctx, view, state, at);
  const say = (mouth, extra = {}, at) => draw({ phase: "speaking", mouth, ...extra }, at);
  for (const phase of ["listening", "thinking", "retry"]) {
    assert.deepEqual(draw({ phase, mouth: .65, mood: "shy" }), { frame: full[phase], mouth: 0 });
  }
  assert.equal(draw({ phase: "idle" }, 3.14).frame, full.blink);
  assert.equal(say(.05).frame, full.idle);
  assert.equal(say(.1).frame, full.talk);
  assert.equal(say(.05).frame, full.talk);
  assert.equal(say(.01).frame, full.idle);
  assert.equal(say(.8, {}, 8.55).frame, full.talkBlink);
  assert.equal(say(.8, { mood: "shy" }).frame, full.moods.shy.talk);
  assert.equal(say(.8, { mood: "shy", intensity: 0 }).frame, full.talk);
  assert.equal(say(0, { mood: "shy" }).frame, full.moods.shy.idle);
  assert.equal(say(.8, { mood: "happy" }).frame, full.talk);
  assert.equal(say(2).mouth, 1);
  assert.equal(say(NaN).mouth, 0);
  draw({ phase: "idle" });
  assert.equal(say(.06).frame, full.idle);
});

test("PNG headers, dimensions, total pixel budget and cleanup on partial failure", async t => {
  const { decoded, closed } = screen(t);
  for (const invalid of [new Blob(), new Blob([Buffer.alloc(40)]), header(0, 64), header(4097, 64)]) {
    await assert.rejects(createSprite(basic, () => invalid), /PNG/);
  }
  await assert.rejects(createSprite(full, () => header(3000, 3000)), /6400/);
  assert.equal(decoded.length, 0);
  await assert.rejects(createSprite(full, file => file === full.idle ? header() : header(48, 63)), /同尺寸/);
  assert.deepEqual(closed, [1]);
  await assert.rejects(createSprite(basic, () => header(64, 48)), /方向/);
  assert.deepEqual(closed, [1, 2]);
});
