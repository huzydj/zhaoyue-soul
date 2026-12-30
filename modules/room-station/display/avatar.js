import { roomDialogue } from "./dialogue.js";
import { startFrame } from "./frame.js";
import { createPerformance, modelChannels, presentationAxes } from "./performance.js";

const canvas = document.querySelector("canvas");
const status = document.querySelector("#status");
const enableAudio = document.querySelector("#enable-audio");
const viewButton = document.querySelector("#view");
const avatarState = document.querySelector("#avatar-state");
const views = ["half", "full"];
const stateLabels = { listening: "聆听中", retry: "请再说一遍", thinking: "思考中", idle: "待机" };
const options = new URLSearchParams(location.search);
const kiosk = options.has("kiosk");

function report(error) {
  status.textContent = error.message;
  status.hidden = false;
}

async function loadCubism(name) {
  for (const asset of ["core", "pixi", "cubism"]) {
    await new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.onload = resolve;
      script.onerror = () => reject(new Error("无法载入本机 Cubism 组件 " + asset));
      script.src = "./vendor/" + asset + ".js";
      document.head.append(script);
    });
  }
  const app = new PIXI.Application({
    view: canvas, width: 1920, height: 1080, resolution: 1,
    backgroundAlpha: 0, antialias: false, autoStart: false,
    powerPreference: "low-power",
  });
  const model = await PIXI.live2d.Live2DModel.from("./model/" + encodeURIComponent(name), {
    autoUpdate: false, autoInteract: false, motionPreload: "NONE",
  });
  model.anchor.set(0.5, 0);
  app.stage.addChild(model);
  return { model, app };
}

async function createAvatar() {
  const response = await fetch("./controls");
  if (!response.ok) throw new Error("控制参数清单载入失败");
  const catalog = await response.json();
  document.querySelector("#assistant-name").textContent = catalog.assistantName;
  document.querySelector("#workstation-title").textContent = catalog.workstationLabel;
  const room = document.querySelector(".room");
  const frameOnly = catalog.renderer === "frame";
  room.dataset.frameOnly = String(frameOnly);
  room.dataset.background = String(Boolean(catalog.hasBackground));
  room.dataset.phase = "idle";
  if (!frameOnly) void import("./dashboard.js").catch(report);
  startFrame();
  let sprite, ctx;
  if (catalog.renderer === "sprite") {
    const { createSprite } = await import("./sprite.js");
    sprite = await createSprite(catalog.sprite, file => "./model/" + encodeURIComponent(file));
    canvas.width = 1920;
    canvas.height = 1080;
    ctx = canvas.getContext("2d");
  }
  const { model, app } = frameOnly || sprite ? {} : await loadCubism(catalog.model);
  const internal = model?.internalModel;
  const core = internal?.coreModel;
  const profile = catalog.avatarProfile ?? {};
  if (profile.maskSize && internal?.renderer?.setClippingMaskBufferSize) {
    const gl = app.renderer.gl;
    internal.renderer.setClippingMaskBufferSize(Math.min(profile.maskSize, gl.getParameter(gl.MAX_TEXTURE_SIZE)));
  }
  // Some idle clips already animate breath. Do not double their amplitude.
  internal?.breath?.setParameters(internal.breath.getParameters().filter(
    parameter => profile.idleBreath !== false && parameter.parameterId === "ParamBreath",
  ));
  const parameterControls = new Map(catalog.parameters.map(entry => [entry.id, entry]));
  const partControls = new Map(catalog.parts.map(entry => [entry.id, entry]));
  const parameters = new Map();
  const parts = new Map();
  let tailWag;
  let idleTail;
  const manager = internal?.motionManager;
  const expressionManager = manager?.expressionManager;
  const settings = internal?.settings ?? {};
  const expressions = (settings.expressions ?? []).map(({ Name }) => Name);
  const motions = Object.keys(settings.motions ?? {}).filter(name => name !== "Idle");
  const { available, mouthIds, tailSegments } = modelChannels(core?.getModel().parameters.ids ?? [], settings.groups, profile);
  const physics = settings.physics && catalog.avatarProfile
    ? await (await fetch(new URL(settings.physics, new URL("./model/", location.href)))).json()
    : null;
  const axes = presentationAxes(available, physics);
  const perform = core && createPerformance(profile, axes);
  if (settings.motions?.Idle?.length) {
    const idle = await manager.loadMotion("Idle", 0);
    idle?.setIsLoop(true);
    idle?.setIsLoopFadeIn(false);
  }

  const modelWidth = model?.width;
  const modelHeight = model?.height;

  let view;
  function setView(next) {
    if (!views.includes(next)) throw new RangeError(`不支持的视角：${next}`);
    if (model) {
      const heightFraction = next === "half" ? 0.44 : 1;
      const scale = Math.min(1200 / modelWidth, (app.screen.height - 72) / (modelHeight * heightFraction));
      model.scale.set(scale);
      model.position.set(703, 36);
    }
    view = next;
    viewButton.textContent = next === "half" ? "全身" : "半身";
    canvas.dataset.view = next;
  }
  function toggleView() {
    setView(view === "half" ? "full" : "half");
  }
  setView(options.get("view") === "full" ? "full" : "half");
  viewButton.hidden = frameOnly;
  viewButton.addEventListener("click", toggleView);
  document.addEventListener("keydown", event => {
    if (event.target.closest?.("select, input, textarea, [contenteditable=true]") || event.isComposing) return;
    if (event.code === "KeyV" && !event.repeat && !event.ctrlKey && !event.altKey && !event.metaKey) {
      toggleView();
    }
  });

  let frameRequest;
  let frameDeadline;
  let idleFrames = 0;
  let previousFrame;
  let expressionUntil = 0;
  let controlsUntil = 0;
  let manualMouth = null;
  let mouth = null;
  let speaking;
  let context;
  let analyser;
  let waveform;
  let requestedState = "idle";
  let displayedState;
  let elapsed = 0;
  let phase = "idle";
  let transitionUntil = 0;

  function setState(state = "idle") {
    if (state === "retry" || !Object.hasOwn(stateLabels, state)) throw new RangeError(`不支持的状态：${state}`);
    requestedState = state;
  }

  function setOverrides(values, controls, target, release = () => {}) {
    if (values !== null && (typeof values !== "object" || Array.isArray(values))) {
      throw new TypeError("控制值须为 ID 到数值的对象，或 null");
    }
    const updates = values === null ? [...target.keys()].map(id => [id, null]) : Object.entries(values);
    for (const [id, value] of updates) {
      const entry = controls.get(id);
      if (!entry || (value !== null && (!Number.isFinite(value) || value < entry.min || value > entry.max))) {
        throw new RangeError(`无效的控制值：${id}`);
      }
    }
    for (const [id, value] of updates) {
      if (value === null) {
        if (target.delete(id)) release(id);
      } else {
        target.set(id, value);
      }
    }
    controlsUntil = performance.now() + 1000;
  }

  function wagTail(strength = 0.6) {
    if (strength !== null && (!Number.isFinite(strength) || strength < 0 || strength > 1)) {
      throw new RangeError("摇尾巴幅度须为 0–1");
    }
    tailWag = strength ? { strength, start: performance.now() } : undefined;
  }

  function applyParameters() {
    for (const [id, value] of parameters) core.setParameterValueById(id, value);
  }

  function sampleMouth() {
    // Sample output once per frame. The pose and the final lip override must
    // see the same level, including a pause or an interrupted utterance.
    mouth = manualMouth ?? (dialogue.phase === "speaking" ? 0 : null);
    if (speaking?.source) {
      analyser.getByteTimeDomainData(waveform);
      let sum = 0;
      for (const sample of waveform) sum += ((sample - 128) / 128) ** 2;
      mouth = Math.min(1, Math.sqrt(sum / waveform.length) * 6);
    }
  }

  function applyPerformance() {
    sampleMouth();
    idleTail = perform(core, elapsed, {
      phase, preset: dialogue.preset, mood: dialogue.mood, preparing: dialogue.preparing, mouth,
      manualMotion: manager.state.currentPriority > 1, manualExpression,
    });
    applyParameters();
  }

  if (internal?.physics) {
    const evaluate = internal.physics.evaluate.bind(internal.physics);
    internal.physics.evaluate = (target, delta) => {
      // The motion baseline has already been saved. Manual inputs can drive physics
      // without being written back into the idle curves.
      applyPerformance();
      evaluate(target, delta);
    };
  } else internal?.on("beforeModelUpdate", applyPerformance);

  function render(now) {
    frameRequest = undefined;
    if (document.hidden) {
      previousFrame = undefined;
      idleFrames = 0;
      return;
    }
    if (tailWag && now - tailWag.start >= 1700) tailWag = undefined;
    const nextPhase = dialogue.phase !== "idle" ? dialogue.phase
      : speaking?.source || manualMouth !== null ? "speaking" : requestedState;
    if (nextPhase !== phase) {
      phase = nextPhase;
      room.dataset.phase = phase;
      transitionUntil = now + 1100;
    }
    const active = speaking?.source || manualMouth !== null || tailWag ||
      manager?.state.currentPriority > 1 || now < expressionUntil || now < controlsUntil || now < transitionUntil;
    const currentState = dialogue.phase !== "idle" ? (stateLabels[dialogue.phase] ?? "说话中")
      : speaking?.source || manualMouth !== null ? "说话中"
      : speaking ? "准备语音" : manager?.state.currentPriority > 1 || tailWag ? "动作中"
      : now < expressionUntil ? "表情切换" : stateLabels[requestedState];
    if (displayedState !== currentState) {
      avatarState.textContent = currentState;
      displayedState = currentState;
    }
    if (!kiosk) {
      frameRequest = requestAnimationFrame(render);
      if (!active && previousFrame !== undefined && ++idleFrames < 2) return;
    }
    idleFrames = 0;
    elapsed = previousFrame === undefined ? 0 : Math.min(now - previousFrame, 100);
    previousFrame = now;
    if (sprite) {
      sampleMouth();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      sprite.draw(ctx, { x: 75, y: 0, width: 1200, height: 1080 }, {
        phase, preset: dialogue.preset, mood: dialogue.mood, mouth, closeUp: view === "half",
      }, now / 1000);
    } else if (model) {
      model.update(elapsed);
      app.render();
    }
    if (kiosk) {
      const interval = 1000 / (active ? 75 : 25);
      frameDeadline = Math.max(now, (frameDeadline ?? now) + interval);
      frameRequest = setTimeout(() => render(performance.now()), Math.max(0, frameDeadline - performance.now()));
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (frameOnly) return;
    if (kiosk) clearTimeout(frameRequest);
    else cancelAnimationFrame(frameRequest);
    previousFrame = undefined;
    frameDeadline = undefined;
    if (kiosk) render(performance.now());
    else frameRequest = requestAnimationFrame(render);
  });
  internal?.on("beforeModelUpdate", () => {
    if ((tailWag || idleTail) && manager.state.currentPriority <= 1) {
      const progress = tailWag ? Math.max(0, (performance.now() - tailWag.start) / 1700) : idleTail.progress;
      const amount = (tailWag ?? idleTail).strength * Math.sin(Math.PI * Math.min(progress, 1));
      for (const [segment, id] of tailSegments.entries()) {
        if (!axes.has(id)) continue;
        core.addParameterValueById(id, amount * Math.sin(4 * Math.PI * progress - segment * .46));
      }
    }
    applyParameters();
    for (const [id, opacity] of parts) core.setPartOpacityById(id, opacity);
    // An expression such as surprise must not open the mouth before the first
    // audio sample or while the room player is paused.
    if (mouth !== null) {
      for (const id of mouthIds) core.setParameterValueById(id, mouth * (profile.mouthMax ?? 1));
    }
  });

  function unlockAudio() {
    if (!kiosk && context?.state !== "running" && navigator.userActivation && !navigator.userActivation.hasBeenActive) {
      return Promise.reject(new Error("请先点击页面启用语音"));
    }
    if (!context) {
      context = new AudioContext();
      analyser = context.createAnalyser();
      analyser.fftSize = 512;
      waveform = new Uint8Array(analyser.fftSize);
      analyser.connect(context.destination);
    }
    return context.resume();
  }

  function stopSpeech() {
    const clip = speaking;
    speaking = undefined;
    if (clip) {
      clip.abort.abort();
      clip.source?.stop();
    }
  }

  async function speak(input) {
    if (typeof input !== "string" && !(input instanceof ArrayBuffer)) {
      throw new TypeError("speak() 需要音频 URL 或 ArrayBuffer");
    }
    const clip = { abort: new AbortController() };
    stopSpeech();
    speaking = clip;
    try {
      await unlockAudio();
      if (speaking !== clip) return false;
      let bytes = input;
      if (typeof input === "string") {
        const response = await fetch(input, { signal: clip.abort.signal });
        if (!response.ok) throw new Error(`音频载入失败（HTTP ${response.status}）`);
        bytes = await response.arrayBuffer();
      }
      const buffer = await context.decodeAudioData(bytes.slice(0));
      if (speaking !== clip) return false;
      const source = context.createBufferSource();
      clip.source = source;
      source.buffer = buffer;
      source.connect(analyser);
      await new Promise((resolve, reject) => {
        source.onended = resolve;
        try {
          source.start();
        } catch (error) {
          reject(error);
        }
      });
      return speaking === clip;
    } catch (error) {
      if (speaking === clip) throw error;
      return false;
    } finally {
      clip.source?.disconnect();
      if (speaking === clip) speaking = undefined;
      if (!speaking && context?.state === "running") void context.suspend().catch(() => {});
    }
  }

  function applyExpression(name) {
    if (!expressionManager) return false;
    if (name === null) {
      // Reset both the renderer and the expression manager's async reservation.
      expressionManager.reserveExpressionIndex = -1;
      expressionManager.currentExpression = expressionManager.defaultExpression;
      expressionManager.resetExpression();
      expressionUntil = performance.now() + 1000;
      return true;
    }
    if (!expressions.includes(name)) throw new RangeError(`不支持的表情：${name}`);
    if (expressionManager.currentExpression === expressionManager.expressions[expressionManager.getExpressionIndex(name)]) {
      expressionManager.reserveExpressionIndex = -1;
      return true;
    }
    return model.expression(name).then(applied => {
      if (applied) expressionUntil = performance.now() + 1000;
      return applied;
    });
  }

  let manualExpression = null, stageExpression = null, stageTail;
  const dialogue = roomDialogue({
    assistantName: catalog.assistantName,
    perform(cue) {
      if (stageTail && stageTail === tailWag) tailWag = undefined;
      if (core && cue.tail) wagTail(profile.tail ? cue.tail * .4 : cue.tail);
      stageTail = cue.tail ? tailWag : undefined;
      const expression = !profile.moods?.[dialogue.mood] && expressions.includes(cue.expression) ? cue.expression : null;
      if (stageExpression !== expression) {
        stageExpression = expression;
        if (manualExpression === null) Promise.resolve(applyExpression(expression)).catch(report);
      }
    },
    releaseMouth() { manualMouth = null; requestedState = "idle"; },
    report,
  });
  if (!frameOnly) {
    if (kiosk) render(performance.now());
    else frameRequest = requestAnimationFrame(render);
  }
  return Object.freeze({
    get view() { return view; },
    setView,
    setState,
    setDialogue: dialogue.setDialogue,
    setPreset: dialogue.setPreset,
    setSubtitles: dialogue.setSubtitles,
    resetDialogue: dialogue.reset,
    getControls: () => structuredClone(catalog),
    setParameters(values = null) {
      setOverrides(values, parameterControls, parameters);
    },
    setParts(values = null) {
      setOverrides(values, partControls, parts, id => core.setPartOpacityById(id, partControls.get(id).default));
    },
    wagTail,
    expressions: Object.freeze(expressions),
    motions: Object.freeze(motions),
    unlockAudio,
    speak,
    stopSpeech,
    setMouth(value = null) {
      if (value !== null && (!Number.isFinite(value) || value < 0 || value > 1)) {
        throw new RangeError("口型数值必须为 0–1，或传 null 恢复默认");
      }
      manualMouth = value;
    },
    setExpression(name = null) {
      const result = applyExpression(name ?? stageExpression);
      manualExpression = name;
      return result;
    },
    playMotion(name) {
      if (!motions.includes(name)) throw new RangeError(`不支持的动作：${name}`);
      return model.motion(name, 0, PIXI.live2d.MotionPriority.FORCE);
    },
  });
}

window.zhaoyueReady = createAvatar();
try {
  const avatar = await window.zhaoyueReady;
  window.zhaoyue = avatar;
  status.hidden = true;
  if (options.has("control")) {
    const events = new EventSource("./events");
    let waitingSpeech;
    function say(input) {
      waitingSpeech = input;
      if (!kiosk && navigator.userActivation && !navigator.userActivation.hasBeenActive) {
        enableAudio.hidden = false;
        return;
      }
      waitingSpeech = undefined;
      enableAudio.hidden = true;
      status.hidden = true;
      avatar.speak(input).catch(report);
    }
    enableAudio.onclick = () => say(waitingSpeech);
    events.onerror = () => avatar.resetDialogue();
    events.onmessage = async event => {
      try {
        const { action, value } = JSON.parse(event.data);
        if (action === "speak") say(value);
        if (action === "stopSpeech") {
          waitingSpeech = undefined;
          enableAudio.hidden = true;
          avatar.stopSpeech();
        }
        if (action === "expression") await avatar.setExpression(value);
        if (action === "motion") await avatar.playMotion(value);
        if (action === "mouth") avatar.setMouth(value);
        if (action === "view") avatar.setView(value);
        if (action === "state") avatar.setState(value);
        if (action === "dialogue") avatar.setDialogue(value);
        if (action === "preset") avatar.setPreset(value);
        if (action === "subtitles") avatar.setSubtitles(value);
        if (action === "parameters") avatar.setParameters(value);
        if (action === "parts") avatar.setParts(value);
        if (action === "tail") avatar.wagTail(value);
      } catch (error) {
        report(error);
      }
    };
  }
} catch (error) {
  avatarState.textContent = "载入失败";
  status.textContent = `形象载入失败：${error.message}`;
  console.error(error);
}
