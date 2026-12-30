// Only the display decides which slide is current. A single timed poll watches
// for the next slide, a withdrawn favorite or the owner switching the frame off.
let stopFrame;
export function startFrame() {
  stopFrame?.();
  const room = document.querySelector(".room");
  const image = document.querySelector("#album-frame");
  if (!room || !image) return;
  let timer, request, objectUrl, key, running = false;
  const visible = () => !document.hidden &&
    (room.dataset.phase === "idle" || room.dataset.frameOnly === "true");

  function hide(empty = true) {
    image.toggleAttribute("data-empty", empty);
    image.hidden = true;
    image.removeAttribute("src");
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = key = undefined;
  }

  async function poll() {
    const pending = request = new AbortController();
    const timeout = setTimeout(() => {
      pending.abort();
      if (request === pending) hide();
    }, 2500);
    try {
      const response = await fetch("/album-frame", {
        signal: pending.signal, credentials: "omit", redirect: "error", cache: "no-store",
        mode: "same-origin", headers: { "X-Album-Frame": key || "current" },
      });
      if (request !== pending || pending.signal.aborted) return;
      const next = response.headers.get("X-Album-Frame");
      if (response.status === 204 && key && next === key) return;
      if (response.status !== 200 || !/^[a-f0-9]{64}$/.test(next) ||
          response.headers.get("Content-Type") !== "image/jpeg") return hide();
      const blob = await response.blob();
      if (request !== pending || pending.signal.aborted || !visible()) return;
      hide(false);
      image.src = objectUrl = URL.createObjectURL(blob);
      await image.decode();
      if (request !== pending || pending.signal.aborted || !visible()) return;
      key = next;
      image.hidden = false;
    } catch {
      if (request === pending) hide();
    } finally {
      clearTimeout(timeout);
      if (request === pending) {
        request = undefined;
        if (visible()) timer = setTimeout(poll, 2000);
      }
    }
  }

  function pause() {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
    hide();
  }
  function sync() {
    if (running === visible()) return;
    running = visible();
    pause();
    if (running) void poll();
  }
  const changes = new MutationObserver(sync);
  changes.observe(room, { attributes: true, attributeFilter: ["data-phase", "data-frame-only"] });
  document.addEventListener("visibilitychange", sync);
  stopFrame = () => {
    changes.disconnect();
    document.removeEventListener("visibilitychange", sync);
    pause();
  };
  sync();
  return stopFrame;
}
