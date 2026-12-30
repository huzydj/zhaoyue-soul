import assert from "node:assert/strict";
import test from "node:test";
import { createPerformance, modelChannels, presentationAxes } from "./performance.js";

// Cubism restores the motion baseline after each render.
function stage(preset = "natural", step = 40, profile = {}, available) {
  const perform = createPerformance(profile, available);
  let values;
  const core = {
    getParameterValueById: id => values[id] ?? 0,
    setParameterValueById: (id, value) => { values[id] = value; },
    addParameterValueById: (id, value) => { values[id] = (values[id] ?? 0) + value; },
  };
  return (ms, phase = "idle", options = {}, baseline = {}) => {
    let tail;
    for (let t = 0; t < ms; t += step) {
      values = { ...baseline };
      tail = perform(core, Math.min(step, ms - t), { phase, preset, ...options });
    }
    return { ...values, tail };
  };
}

test("short accents follow the first admitted mood without replacing physics or looping", () => {
  const axes = presentationAxes(new Set(["Main", "Hair", "Outfit"]), {
    PhysicsSettings: [{ Output: [{ Destination: { Id: "Hair" } }] }],
  });
  assert.deepEqual([...axes], ["Main"]);
  const curve = { duration: 1, tracks: { Main: [0, .8, 0], Hair: [0, 3, 0], Outfit: [1, 1] } };
  const profile = { accents: { playful: curve, listening: curve, warm: curve } };
  for (const step of [1000 / 75, 40]) {
    const play = stage("natural", step, profile, axes);
    assert.ok(play(500, "listening").Main > .5);
    assert.ok(!play(1100, "listening").Main);
    assert.ok(!play(1400, "speaking").Main);
    const mood = { mood: "playful", intensity: .75 };
    const beat = play(500, "speaking", mood);
    assert.ok(beat.Main > .38 && beat.Main <= .6);
    assert.equal(beat.Hair, undefined);
    assert.equal(beat.Outfit, undefined);
    assert.ok(!play(1100, "speaking", { mood: "warm" }).Main);
    assert.ok(!play(500, "speaking", mood).Main);
    assert.ok(!play(500, "listening", { manualMotion: true }).Main);
    assert.ok(!play(300, "listening").Main);
    assert.ok(!play(500, "speaking", { ...mood, intensity: 0 }).Main);
  }
});

test("profile respects model channels, motion baselines, manual priority and release", () => {
  const profile = {
    phases: { listening: { Detail: .4 }, thinking: { Detail: .25 }, speaking: { Detail: .1 } },
    moods: { warm: { Detail: -.2, Blink: .5, Lips: .7, Missing: 2 } },
    tail: ["Missing", "Tail", "Blink", "Lips"],
  };
  const model = modelChannels(["Tail", "Blink", "Lips", "Detail", "ParamMouthOpenY", "ParamEyeLOpen"], [
    { Name: "EyeBlink", Ids: ["Blink"] }, { Name: "LipSync", Ids: ["Lips"] },
  ], profile);
  assert.deepEqual(model.mouthIds, ["Lips"]);
  assert.deepEqual(model.tailSegments, ["Tail"]);
  assert.deepEqual([...model.available], ["Tail", "Detail"]);
  assert.deepEqual(modelChannels(["ParamMouthOpenY"], [], {}).mouthIds, ["ParamMouthOpenY"]);
  for (const step of [1000 / 75, 40]) {
    const play = stage("natural", step, profile, model.available);
    const baseline = { Detail: .5, Blink: 0, Lips: 0 };
    const tick = (ms, phase, extra) => play(ms, phase, extra, baseline);
    const first = tick(40, "listening");
    assert.ok(first.Detail > .5 && first.Detail < .65);
    assert.ok(Math.abs(tick(2400, "listening").Detail - .9) < .001);
    assert.ok(Math.abs(tick(1500, "thinking", { preparing: true }).Detail - .5) < .001);
    assert.ok(Math.abs(tick(1500, "speaking").Detail - .6) < .001);
    const face = tick(1800, "speaking", { mood: "warm" });
    assert.ok(Math.abs(face.Detail - .3) < .001);
    assert.equal(face.Blink, 0);
    assert.equal(face.Lips, 0);
    assert.equal(face.Missing, undefined);
    assert.equal(face.ParamAngleX, undefined);
    assert.equal(tick(40, "speaking", { mood: "warm", manualMotion: true }).Detail, .5);
    assert.equal(tick(40, "speaking", { mood: "warm", manualExpression: "custom" }).Detail, .5);
    tick(1000, "listening");
    assert.ok(tick(40, "idle").Detail > .5);
    assert.equal(tick(2200, "idle").Detail, .5);
  }
});

test("real playback energy can add a small nod without inventing speech", () => {
  const profile = { speechNod: .4 };
  const play = stage("natural", 40, profile);
  play(2000, "speaking", { mood: "focused", mouth: 0 });
  assert.ok(Math.abs(play(1000, "speaking", { mouth: 1 }).ParamAngleY + .4) < .001);
  assert.ok(Math.abs(play(1000, "speaking", { mouth: 0 }).ParamAngleY) < .001);
  assert.ok(Math.abs(play(1000, "idle", { mouth: 1 }).ParamAngleY) < .001);
});

test("intensity blends only the mood while preserving the speaking beat, phase and audio", () => {
  const profile = { phases: { speaking: { Detail: .2, Stance: .22 } }, moods: { happy: { Detail: .6 } }, speechNod: .35 };
  const sample = (intensity, mood = "happy") => stage("natural", 40, profile)(440, "speaking", { mood, intensity, mouth: 1 });
  const neutral = sample(1, null);
  const full = sample(1);
  const half = sample(.5);
  assert.deepEqual(sample(0), neutral);
  assert.deepEqual(sample(-1), neutral);
  assert.deepEqual(sample(), full);
  assert.deepEqual(sample(2), full);
  assert.ok(neutral.ParamAngleY < -3.5 && neutral.Detail > 0);
  assert.ok(full.ParamAngleY > 1 && full.Detail > neutral.Detail);
  assert.equal(half.Stance, neutral.Stance);
  for (const id of ["ParamAngleY", "ParamAngleZ", "Detail"]) {
    assert.ok(Math.abs(half[id] - (neutral[id] + full[id]) / 2) < .0001);
  }
  const listen = intensity => stage("natural", 40, profile)(380, "listening", { mood: "happy", intensity });
  assert.deepEqual(listen(0), listen(1));
});

test("idle eyes lead the head, the body follows, and the next look is different", () => {
  const play = stage();
  assert.equal(play(4700).ParamAngleX, 0);
  const early = play(500);
  assert.ok(early.ParamEyeBallX / .558 > early.ParamAngleX / 9.6);
  assert.ok(early.ParamAngleX / 9.6 > early.ParamBodyAngleX / 2.208);
  const right = play(1000);
  assert.ok(right.ParamAngleX > 9 && right.tail.strength > 0);
  assert.ok(Math.abs(play(3200).ParamAngleX) < .1);
  const left = play(16400);
  assert.ok(left.ParamAngleX < -8 && left.ParamEyeBallY > 0 && left.ParamAngleY < 0);
  assert.equal(left.tail, null);
});

test("presets change idle pacing, calm suppresses accents and manual clips own the pose", () => {
  assert.ok(stage("lively")(4700).ParamAngleX > 10);
  const calm = stage("calm");
  assert.equal(calm(6100).ParamAngleX, 0);
  assert.equal(calm(500, "retry").ParamAngleZ, 0);
  assert.equal(calm(800, "speaking", { mood: "playful" }).ParamAngleX, 0);
  const play = stage();
  play(6000);
  const manual = play(40, "idle", { manualMotion: true }, { ParamAngleX: -12.5 });
  assert.deepEqual(manual, { ParamAngleX: -12.5, tail: null });
  assert.equal(play(1000, "idle", { manualExpression: "害羞" }, { ParamEyeBallY: -.4 }).ParamEyeBallY, -.4);
});

test("listening interrupts a glance smoothly, nods once, then retry tilts", () => {
  const play = stage();
  play(6100);
  const turn = play(40, "listening");
  assert.ok(turn.ParamAngleX > 6 && turn.ParamAngleX < 9.6 && !turn.tail);
  assert.ok(play(400, "listening").ParamAngleY < -2);
  const still = play(4000, "listening");
  assert.ok(Math.abs(still.ParamAngleX) < .1 && Math.abs(still.ParamAngleY) < .1);
  assert.ok(play(1000, "retry").ParamAngleZ > 5);
});

test("thinking waits before looking up, then returns when text arrives before audio", () => {
  const play = stage();
  assert.equal(play(440, "thinking").ParamAngleX, 0);
  const look = play(900, "thinking");
  assert.ok(look.ParamAngleX < -6 && look.ParamEyeBallY < 0 && look.ParamAngleY > 3);
  assert.ok(Math.abs(play(660, "thinking", { preparing: true }).ParamAngleX) < .2);
  assert.ok(Math.abs(play(4000, "thinking").ParamAngleX) < .1);
});

test("speaking accents survive frame rate changes and do not replay on renewals", () => {
  for (const step of [1000 / 75, 40]) {
    const play = stage("natural", step);
    play(1000, "listening");
    const answer = play(840, "speaking", { mood: "playful" });
    assert.ok(answer.ParamAngleX > 5 && answer.ParamAngleZ < -4);
    play(3200, "speaking", { mood: "playful" });
    assert.ok(Math.abs(play(840, "speaking", { mood: "playful" }).ParamAngleX) < .1);
    assert.ok(play(800, "speaking", { mood: "shy" }).ParamAngleX > -2.1);
    assert.ok(Math.abs(play(1200).ParamAngleX) < .1);
  }
  const reply = mood => stage()(800, "speaking", { mood });
  assert.ok(reply("shy").ParamAngleX < -7);
  assert.ok(reply("surprised").ParamAngleY > 0);
  assert.ok(reply("sad").ParamEyeBallY > 0);
  assert.ok(reply("angry").ParamAngleX > 3);
  assert.ok(reply("sleepy").ParamAngleZ < -4);
});
