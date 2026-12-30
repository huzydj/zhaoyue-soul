// Positive yaw is toward the dashboard. Keep the model's own idle motion
// running underneath the short performance accents.
const styles = {
  natural: { sway: 1, accent: 1, tempo: 1 },
  lively:  { sway: 1.3, accent: 1.18, tempo: 1.3 },
  calm:    { sway: .46, accent: 0, tempo: 1 },
};

// Cubism can allocate dummy IDs for missing parameters. Resolve against this
// model once and reserve blink and lip-sync axes for the motion and player.
export function modelChannels(ids, groups, profile) {
  const available = new Set(ids);
  const group = name => groups?.find(entry => entry.Name === name)?.Ids;
  const lips = group("LipSync");
  const mouthIds = (lips?.length ? lips : ["ParamMouthOpenY"]).filter(id => available.has(id));
  for (const id of [...mouthIds, ...(group("EyeBlink") ?? []), "ParamMouthOpenY", "ParamEyeLOpen", "ParamEyeROpen"]) {
    available.delete(id);
  }
  const tailSegments = (profile.tail ?? ["ParamPartAnimalTail11", "ParamPartAnimalTail12",
    "ParamPartAnimalTail13", "ParamTailSway"]).filter(id => available.has(id));
  return { available, mouthIds, tailSegments };
}

export function presentationAxes(available, physics) {
  const axes = new Set(available);
  for (const group of physics?.PhysicsSettings ?? []) {
    for (const output of group.Output ?? []) axes.delete(output.Destination?.Id);
  }
  for (const id of axes) if (/costume|opacity|cloth|outfit/i.test(id)) axes.delete(id);
  return axes;
}

// A look at the panel, a lower glance to the left, then a short look up.
// Leave different amounts of quiet time between them, independent of the 12s loop.
const glances = [
  { wait: 4.8, hold: 1.25, yaw: 9.6, pitch: 1.8, roll: .9, wag: .32 },
  { wait: 16, hold: 1.6, yaw: -8.7, pitch: -4.2, roll: -1.4, wag: 0 },
  { wait: 23, hold: .8, yaw: 6.7, pitch: 3.6, roll: 1.6, wag: .24 },
  { wait: 19, hold: 1.15, yaw: -9.4, pitch: .8, roll: -2.3, wag: .28 },
];

function smooth(t) {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

function pulse(t, rise, hold, fall) {
  return smooth(t / rise) * (1 - smooth((t - rise - hold) / fall));
}

function interaction(phase, t, mood, preparing) {
  if (phase === "listening") {
    return { pitch: -3.4 * pulse(t - .16, .22, .04, .36), roll: 1.4 };
  }
  if (phase === "retry") return { yaw: 3, roll: 5.8, pitch: 1.6 };
  if (phase === "thinking" && !preparing) {
    const look = pulse(t - .48, .48, 1.12, .86);
    return { yaw: -6.8 * look, pitch: 3.6 * look, roll: 2.2 * look, eyeX: -.42 * look, eyeY: -.28 * look };
  }
  if (phase !== "speaking") return {};

  // One accent per turn. Later mood changes can adjust the held pose without
  // repeating the beat on every caption update or resumed audio chunk.
  const beat = pulse(t, .26, .12, .66);
  const aside = pulse(t, .48, .46, 1.02);
  switch (mood) {
    case "happy": return { yaw: 2.6 * aside, pitch: 3.8 * beat, roll: -2.4 * aside };
    case "warm": return { pitch: -1.8 * beat, roll: 1.6 };
    case "focused": return { pitch: -2.5 * beat, roll: .3 };
    case "playful": return { yaw: 6.5 * aside, pitch: 2 * beat, roll: -2 - 3 * aside, eyeX: -.16 * aside };
    case "shy": return { yaw: -2 - 6.5 * aside, pitch: -3 - 2 * aside, roll: 3, eyeX: -.24 * aside, eyeY: .26 };
    case "surprised": return { pitch: 6.2 * beat, roll: -1.6 * aside };
    case "sad": return { yaw: -2.4, pitch: -4.8, roll: 2.4, eyeY: .28 };
    case "angry": return { yaw: 4 * aside, pitch: -1.6 - 2.8 * beat, roll: -1.2 };
    case "sleepy": return { pitch: -4.6 - 2.2 * aside, roll: -4.4, eyeY: .18 };
    default: return { pitch: -3.8 * beat, roll: -.9 };
  }
}

export function createPerformance(profile = {}, available) {
  let phase, time = 0, glanceIndex = 0, idleTime = 0;
  let clip, clipTime = 0;
  const pose = {};
  const offsets = new Map();
  for (const group of [profile.phases, profile.moods]) {
    for (const values of Object.values(group ?? {})) {
      for (const id of Object.keys(values)) {
        if (!available || available.has(id)) offsets.set(id, 0);
      }
    }
  }
  const clips = new Map();
  for (const [cue, { duration, tracks }] of Object.entries(profile.accents ?? {})) {
    if (!Number.isFinite(duration) || duration <= 0 || duration > 5) continue;
    const valid = new Map();
    for (const [id, values] of Object.entries(tracks ?? {})) {
      if (available && !available.has(id)) continue;
      if (!Array.isArray(values) || values.length < 2 || values.length > 151 ||
          !values.every(v => Number.isFinite(v) && Math.abs(v) <= 10)) continue;
      valid.set(id, values);
      offsets.set(id, 0);
    }
    if (valid.size) clips.set(cue, { duration, tracks: valid });
  }
  return function perform(core, elapsed, scene) {
    const { preset, mood, preparing, manualMotion, manualExpression } = scene;
    const { sway, accent, tempo } = styles[preset];
    const intensity = Number.isFinite(scene.intensity) ? Math.max(0, Math.min(1, scene.intensity)) : 1;
    const dt = elapsed / 1000;
    if (scene.phase !== phase) {
      phase = scene.phase;
      time = 0;
      idleTime = 0;
      clip = undefined;
    }
    time += dt;
    // A streamed reply may receive its expression after audio starts. Latch
    // one accent, even if subsequent captions adjust the held expression.
    const cue = phase === "speaking" ? mood : phase;
    if (manualMotion || manualExpression) clip = null;
    if (clip === undefined && !preparing && cue && clips.has(cue)) {
      clip = clips.get(cue);
      clipTime = 0;
    }
    if (clip) clipTime += dt;
    if (manualMotion) {
      // Give explicit Cubism clips every axis. Resume from their ending pose.
      for (const id in pose) pose[id] = core.getParameterValueById(id);
      for (const id of offsets.keys()) offsets.set(id, 0);
      idleTime = 0;
      return null;
    }

    const idle = phase === "idle";
    let target = {}, tail = null, look = 0;
    if (idle && accent && !manualExpression) {
      idleTime += dt * tempo;
      const glance = glances[glanceIndex];
      const t = idleTime - glance.wait;
      if (t >= 0) {
        look = pulse(t, .76, glance.hold, 1.06);
        target = {
          yaw: glance.yaw * look, pitch: glance.pitch * look, roll: glance.roll * look,
          // In this rig positive EyeBallY moves the irises down, AngleY lifts the chin.
          eyeX: .058 * glance.yaw * look, eyeY: -.07 * glance.pitch * look,
        };
        const wag = (t - .64) / 2.6;
        if (glance.wag && wag > 0 && wag < 1) tail = { strength: glance.wag * accent, progress: wag };
        if (t > 3.6) {
          idleTime = 0;
          glanceIndex = (glanceIndex + 1) % glances.length;
        }
      }
    } else {
      idleTime = 0;
      target = interaction(phase, time, mood, preparing);
      if (phase === "speaking" && mood && intensity < 1) {
        // Zero intensity still gets the normal speaking beat. Playback energy
        // and state transitions have their own clocks and remain independent.
        const neutral = interaction(phase, time, null, preparing);
        for (const axis of ["yaw", "pitch", "roll", "eyeX", "eyeY"]) {
          target[axis] = (neutral[axis] ?? 0) * (1 - intensity) + (target[axis] ?? 0) * intensity;
        }
      }
    }

    // Filter in real time, eyes first, then head, then shoulders. Blend after
    // Cubism saves its motion baseline so a pose never feeds itself next frame.
    function drive(id, scale, offset, lag, limit) {
      if (available && !available.has(id)) return;
      const base = core.getParameterValueById(id);
      const goal = Math.max(-limit, Math.min(limit, base * scale + (offset ?? 0) * accent));
      const previous = pose[id] ?? goal;
      pose[id] = previous + (goal - previous) * (1 - Math.exp(-dt / lag));
      core.setParameterValueById(id, pose[id]);
    }
    const rest = idle ? (1 - look) * sway : .28 * sway;
    const gaze = idle ? .38 * rest : .06;
    drive("ParamEyeBallX", gaze, target.eyeX, .052, .8);
    // Legacy named expressions may own vertical gaze, including their fade-in.
    if ((manualExpression === "害羞" || (phase === "speaking" && mood === "shy" && !manualExpression && !profile.moods?.shy))
        && (!available || available.has("ParamEyeBallY"))) {
      pose.ParamEyeBallY = core.getParameterValueById("ParamEyeBallY");
    } else {
      drive("ParamEyeBallY", gaze, target.eyeY, .065, .65);
    }
    drive("ParamAngleX", .28 * rest, target.yaw, .155, 11.5);
    const nod = phase === "speaking" ? (scene.mouth ?? 0) * (profile.speechNod ?? 0) : 0;
    drive("ParamAngleY", idle ? .5 * sway : .22 * sway, (target.pitch ?? 0) - nod, .124, 10);
    drive("ParamAngleZ", .21 * rest, target.roll, .19, 8);
    drive("ParamBodyAngleX", .32 * rest, (target.yaw ?? 0) * .23, .31, 3.5);
    drive("ParamBodyAngleY", .62 * sway, (target.pitch ?? 0) * .14, .24, 3);
    drive("ParamBodyAngleZ", .26 * rest, (target.roll ?? 0) * .19, .32, 2.4);

    // Filter the offsets, not the current model value. Cubism restores the
    // motion baseline after each frame, so its own blinks and physics survive.
    const stage = preparing ? null : profile.phases?.[phase];
    const face = phase === "speaking" ? profile.moods?.[mood] : null;
    for (const [id, prior] of offsets) {
      const base = stage?.[id] ?? 0;
      let goal = (base + ((face?.[id] ?? base) - base) * intensity) * (preset === "calm" ? .45 : 1);
      const track = clip?.tracks.get(id);
      if (track && clipTime < clip.duration) {
        const position = clipTime / clip.duration * (track.length - 1);
        const i = Math.min(Math.floor(position), track.length - 2);
        const value = track[i] + (track[i + 1] - track[i]) * (position - i);
        goal += value * accent * (phase === "speaking" ? intensity : 1);
      }
      const lag = track ? .048 : .15;
      const value = manualExpression ? 0 : prior + (goal - prior) * (1 - Math.exp(-dt / lag));
      offsets.set(id, value);
      if (Math.abs(value) > .0001) core.addParameterValueById(id, value);
    }
    return tail;
  };
}
