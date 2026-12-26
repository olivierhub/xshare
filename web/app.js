"use strict";
// The live viewer can move between documents without restarting its stream.
const elements = new Map(Array.from(document.querySelectorAll("[id]"), el => [el.id, el]));
const $ = id => elements.get(id);
let key = location.hash.slice(1) || sessionStorage.getItem("xshare") || "";
history.replaceState(null, "", "/");
let items = [], kind = "window", viewOnly = true, selected = null;
let typedKeys = false, clientLayout = false, previousDisplay = null, chooser = null;
let supportsAudio = false, supportsMetrics = false, supportsResize = false;
let supportsClipboard = false;
let clipboardLimit = 0;
let previews, observer, toastTimer, loading = 0;
let pam = false;
const screenCanvas = $("screen");
const cursorCanvas = $("cursor");
const clientText = $("client-text");
const context = screenCanvas.getContext("2d", {alpha: false});

if ("serviceWorker" in navigator)
  navigator.serviceWorker.register("/sw.js").catch(() => console.warn("Xshare installation unavailable"));
window.addEventListener("beforeinstallprompt", event => {
  event.preventDefault();
  $("install").hidden = false;
  $("install").onclick = async () => {
    $("install").hidden = true;
    try { await event.prompt(); }
    catch { notice("Use your browser’s menu to install Xshare."); }
  };
});
window.addEventListener("appinstalled", () => $("install").hidden = true);

function page(name) {
  if (name !== "viewer") attachViewer();
  (name === "viewer" ? viewer : document.body).append($("notice"));
  $("mast").hidden = name === "viewer";
  for (const id of ["login", "picker", "viewer"]) $(id).hidden = id !== name;
  document.title = name === "viewer" ? selected.app + " · Xshare" : "Xshare";
  if (name === "viewer") {
    if (detached) detached.document.title = $("detached-name").textContent = selected.name;
    compactMode();
  }
}

function notice(text) {
  $("notice").textContent = text;
  $("notice").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $("notice").hidden = true, 4000);
}

async function api(path, options = {}) {
  const response = await fetch("/api/" + path, {
    ...options, headers: {Authorization: "Bearer " + key}, cache: "no-store",
    referrerPolicy: "same-origin", redirect: "error"
  });
  if (!response.ok) throw new Error(String(response.status));
  return response;
}

function stopPreviews() {
  previews?.abort();
  observer?.disconnect();
  for (const img of document.querySelectorAll(".thumb img")) {
    if (img.src) URL.revokeObjectURL(img.src);
  }
  $("grid").replaceChildren();
  $("hidden-list").replaceChildren();
}

function loginForm(password, error = "") {
  $("password").value = $("secret").value = "";
  $("signin").hidden = !password;
  $("pairing").hidden = password;
  $("switch-login").hidden = !pam;
  $("switch-login").textContent = password ? "Use an access key" : "Use desktop password";
  $("auth-error").textContent = error;
  $(password ? "password" : "secret").focus();
}

function logout(error = "") {
  ++loading;
  stopPreviews();
  items = [];
  key = "";
  sessionStorage.removeItem("xshare");
  $("connected").hidden = true;
  $("query").value = "";
  page("login");
  loginForm(pam, error);
}

async function refresh(activate = null) {
  const seq = ++loading;
  $("reload").disabled = true;
  $("auth-error").textContent = "";
  try {
    const data = await (await api("sources?bounds=1")).json();
    if (seq !== loading) return;
    if ($("connected").hidden && data.defaults) {
      $("rate").value = data.defaults.fps;
      $("quality").value = data.defaults.height;
    }
    sessionStorage.setItem("xshare", key);
    items = data.items;
    labelDisplays(items);
    viewOnly = data.viewOnly;
    supportsAudio = data.audio === true && "AudioDecoder" in window && "AudioContext" in window;
    supportsMetrics = data.metrics === true;
    supportsResize = data.resize === true;
    supportsClipboard = data.clipboard === true && !!navigator.clipboard?.writeText;
    configureDevices(data.inputs || [], data.cameraVP8);
    clipboardLimit = data.clipboardLimit || 0;
    typedKeys = data.typedKeys === true;
    clientLayout = data.clientLayout === true;
    $("keyboard").options[0].text = clientLayout ? "Client layout" : "Typed keys";
    if (!clientLayout && !viewOnly) notice("Restart Xshare to enable client keyboard layout support.");
    else if (!supportsMetrics) notice("Restart Xshare to enable sound and host frame statistics.");
    $("host").textContent = data.host;
    $("connected").hidden = false;
    $("monitor-tab").hidden = data.pinned;
    if (data.pinned) kind = "window";
    page("picker");
    drawSources();
    if (activate) {
      const shown = items.find(item => item.id === activate && item.visible);
      if (shown) openSource(shown);
      else notice("The window is still hidden. Restore it on the desktop and refresh.");
    }
  } catch (error) {
    if (seq !== loading) return;
    if (error.message === "401") logout("Access expired or invalid. Please reconnect.");
    else if (!$("login").hidden || $("connected").hidden) logout("Cannot reach the desktop. Check that Xshare is running.");
    else notice("Could not refresh sources. Check the connection.");
  } finally {
    $("reload").disabled = false;
  }
}

async function preview(img, signal) {
  try {
    const blob = await (await api("preview/" + img.dataset.id, {signal})).blob();
    if (signal.aborted) return;
    img.src = URL.createObjectURL(blob);
    img.hidden = false;
  } catch { /* A closed or hidden window keeps its placeholder until refresh. */ }
}

function labelDisplays(list) {
  const displays = list.filter(w => w.kind === "monitor");
  if (displays.length < 2) return;
  for (const w of list) {
    if (w.kind !== "window" || !w.visible || w.x == null) continue;
    let largest = 0;
    for (const d of displays) {
      const width = Math.min(d.x + d.width, w.x + w.width) - Math.max(d.x, w.x);
      const height = Math.min(d.y + d.height, w.y + w.height) - Math.max(d.y, w.y);
      if (width > 0 && height > 0 && width * height > largest) {
        largest = width * height;
        w.display = d.name;
      }
    }
  }
}

function description(w) {
  const size = w.visible ? w.width + " × " + w.height : viewOnly ? "Hidden" : "Show on desktop";
  return [w.app, w.display, size].filter(Boolean).join("  ·  ");
}

function drawSources() {
  stopPreviews();
  previews = new AbortController();
  const {signal} = previews;
  observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      observer.unobserve(entry.target);
      preview(entry.target.querySelector("img"), signal);
    }
  });
  for (const type of ["window", "monitor"]) {
    const tab = $(type + "-tab");
    tab.setAttribute("aria-pressed", type === kind);
    tab.querySelector("span").textContent = items.filter(item => item.kind === type).length;
  }
  $("query").placeholder = kind === "monitor" ? "Find a display" : "Find a window";
  $("grid").classList.toggle("displays", kind === "monitor");
  const query = $("query").value.trim().toLowerCase();
  const matches = items.filter(item => item.kind === kind &&
    [item.name, item.app, item.display].join(" ").toLowerCase().includes(query));
  $("empty").textContent = matches.length ? "" : query ? "No matching sources." : "No sources available. Try refreshing.";
  for (const item of matches) {
    const tile = $("tile").content.firstElementChild.cloneNode(true);
    tile.querySelector("strong").textContent = item.name;
    tile.querySelector("small").textContent = description(item);
    tile.title = item.name;
    if (item.visible) {
      tile.querySelector("img").dataset.id = item.id;
      if (kind === "monitor") tile.querySelector("use").setAttribute("href", "#display");
      tile.onclick = () => openSource(item);
      $("grid").append(tile);
      observer.observe(tile);
    } else {
      tile.disabled = viewOnly;
      tile.onclick = async () => {
        tile.disabled = true;
        try {
          await api("restore/" + item.id, {method: "POST"});
          await new Promise(resolve => setTimeout(resolve, 450));
          if (!signal.aborted) await refresh(item.id);
        } catch { notice("Could not activate this window. Try refreshing."); }
        tile.disabled = false;
      };
      $("hidden-list").append(tile);
    }
  }
  const count = $("hidden-list").childElementCount;
  $("hidden-windows").hidden = count === 0;
  $("hidden-windows").open = !matches.some(i => i.visible) || !!query;
  $("hidden-windows").querySelector("span").textContent = count;
}

$("switch-login").onclick = () => loginForm($("signin").hidden);
$("signin").onsubmit = async event => {
  event.preventDefault();
  const submit = $("signin").querySelector("button");
  if (!pam || submit.disabled) return;
  submit.disabled = $("switch-login").disabled = true;
  $("auth-error").textContent = "";
  try {
    const pending = fetch("/api/login", {
      method: "POST", headers: {"Content-Type": "application/octet-stream"},
      body: $("password").value, cache: "no-store", credentials: "omit",
      referrerPolicy: "same-origin", redirect: "error"
    });
    $("password").value = "";
    const response = await pending;
    if (response.status === 429) return loginForm(true, "Too many attempts. Try again in a minute.");
    if (response.status === 401) return loginForm(true, "Sign-in failed. Check your desktop password.");
    if (!response.ok) throw new Error();
    key = (await response.json()).token;
    await refresh();
  } catch {
    loginForm(true, "Cannot sign in. Retry or use an access key.");
  } finally {
    submit.disabled = $("switch-login").disabled = false;
  }
};
$("pairing").onsubmit = event => {
  event.preventDefault();
  key = $("secret").value.trim().split("#").pop();
  $("secret").value = "";
  refresh();
};
$("leave").onclick = () => {
  if (pam) api("logout", {method:"POST", keepalive:true}).catch(() =>
    notice("Disconnected locally. Could not end the session on the desktop."));
  logout();
};
$("reload").onclick = () => refresh();
$("query").oninput = drawSources;
for (const type of ["window", "monitor"]) {
  $(type + "-tab").onclick = () => {
    kind = type;
    $("query").value = "";
    drawSources();
  };
}

let session;
function send(data) {
  if (session?.ws.readyState === WebSocket.OPEN) session.ws.send(data);
}

function focusKeyboard() {
  clientText.disabled = !clientLayout || $("keyboard").value !== "typed";
  screenCanvas.tabIndex = clientText.disabled ? 0 : -1;
  (clientText.disabled ? screenCanvas : clientText).focus({preventScroll: true});
}
function setControl(value) {
  const active = !!value && !viewOnly;
  send(active ? "control" : "watch");
  $("control").setAttribute("aria-pressed", active);
  $("keyboard").hidden = !active || !typedKeys;
  $("input-tools").hidden = $("cursor-info").hidden = !active;
  $("resize").hidden = !active || !supportsResize || selected.kind !== "window";
  if (!active) {
    unlockKeys();
    setResize(false);
    $("camera-settings").hidePopover?.();
    for (const device of sharing.values()) stopDevice(device);
  }
  $("mode").textContent = active ? "Control on" : "View only";
  screenCanvas.classList.toggle("active", active);
  setClipboard(false);
  if (active) focusKeyboard();
  else {
    clientText.disabled = true;
    screenCanvas.tabIndex = 0;
    resetKeyboard();
  }
  if (session) {
    session.pointer = null;
    renderCursor(session);
  }
}
function controlling() {
  return !chooser && screenCanvas.classList.contains("active") && !screenCanvas.hidden;
}
function message(text, retry = "") {
  closeChooser();
  screenCanvas.hidden = true;
  $("surface").hidden = true;
  cursorCanvas.hidden = true;
  $("surface").classList.remove("local-cursor");
  screenCanvas.classList.remove("remote-cursor");
  if (session) session.cursor = null;
  context.clearRect(0, 0, screenCanvas.width, screenCanvas.height);
  $("message").hidden = false;
  $("status").textContent = text;
  $("retry").hidden = !retry;
  $("retry").textContent = retry;
  $("control").disabled = true;
  $("apps-btn").disabled = true;
  $("stats").textContent = "";
  $("hud").hidden = true;
  $("sound").disabled = true;
  $("detach").disabled = !detached;
}
function cleanup() {
  if (!session) return;
  stopSound(session);
  setControl(false);
  const old = session;
  session = null;
  clearInterval(old.timer);
  old.paintWindow?.cancelAnimationFrame(old.repaint);
  resetDecoder(old);
  old.ws.close();
}
// Measure the stage, never the canvas. A new frame or a protruding menu must
// not trigger another host resize. The encoder needs even source dimensions.
function stagePixels() {
  const stage = $("stage"), ratio = stage.ownerDocument.defaultView.devicePixelRatio;
  const rect = stage.getBoundingClientRect();
  return {ratio, width: Math.round(rect.width * ratio),
    height: Math.round(rect.bottom * ratio) - Math.round(rect.top * ratio)};
}

let stageWindow, stageObserver, resizeTimer, resizing = false;
let lastResize = -Infinity, lastSize = "";
function resetResize() {
  stageWindow?.clearTimeout(resizeTimer);
  resizeTimer = null;
  lastResize = -Infinity;
  lastSize = "";
}
function setResize(enabled) {
  if (resizing === enabled) return;
  resizing = enabled;
  resetResize();
  $("resize").setAttribute("aria-pressed", enabled);
  $("resize").querySelector("span").textContent = "";
  stageChanged();
}
$("resize").onclick = () => {
  if (!controlling()) return;
  setResize(!resizing);
  focusKeyboard();
};

function stageChanged() {
  fit();
  if (!resizing || !controlling() || resizeTimer != null) return;
  // Send the first change immediately. While dragging, bound how often the
  // host has to reopen the encoder and always sample the latest dimensions.
  const delay = lastResize + 120 - performance.now();
  if (delay > 0) resizeTimer = stageWindow.setTimeout(resizeHost, delay);
  else resizeHost();
}

function resizeHost() {
  resizeTimer = null;
  if (!resizing || !controlling()) return;
  const {width, height} = stagePixels();
  const limit = +$("quality").value;
  // Avoid downsampling on the host as well as scaling again in the browser.
  const scale = Math.min(1, limit / height, limit * 16 / (9 * width));
  const w = Math.floor(width * scale / 2) * 2, h = Math.floor(height * scale / 2) * 2;
  const request = JSON.stringify(["resize", w, h]);
  if (w < 64 || h < 64 || request === lastSize) return;
  lastSize = request;
  lastResize = performance.now();
  send(request);
}

function fit() {
  if (screenCanvas.hidden) return;
  const {width, height, ratio} = stagePixels();
  const w = screenCanvas.width, h = screenCanvas.height;
  // Leave the odd spare device pixel at the edge instead of resampling text.
  const exact = resizing && w === (width & ~1) && h === (height & ~1);
  const scale = exact ? 1 : Math.min(width / w, height / h);
  const style = $("surface").style;
  style.width = w * scale / ratio + "px";
  style.height = h * scale / ratio + "px";
  style.left = style.top = exact ? "0" : "";
  if (resizing) $("resize").querySelector("span").textContent = exact ? "1:1" : "Scaled";
  if (session?.pointer) renderCursor(session);
}
// A ResizeObserver belongs to its original window even after the stage moves
// to Picture-in-Picture. Keep observation and timers in the visible window.
function observeStage() {
  resetResize();
  stageObserver?.disconnect();
  stageWindow?.removeEventListener("resize", stageChanged);
  stageWindow = $("stage").ownerDocument.defaultView;
  stageObserver = new stageWindow.ResizeObserver(stageChanged);
  stageObserver.observe($("stage"), {box: "devicePixelContentBoxSize" in stageWindow.ResizeObserverEntry.prototype ?
    "device-pixel-content-box" : "content-box"});
  stageWindow.addEventListener("resize", stageChanged);
}
observeStage();

// In Auto only the image comes from X11. Keep its original pixel size and
// move the hotspot with the browser pointer, without a network round trip.
function moveLocalCursor(s, rect) {
  const x = s.pointer.x - rect.left - s.cursor.hotX;
  const y = s.pointer.y - rect.top - s.cursor.hotY;
  cursorCanvas.style.transform = `translate3d(${x}px, ${y}px, 0)`;
}

function renderCursor(s) {
  const mode = controlling() ? $("cursor-mode").value : "host";
  const c = cursorCanvas, shape = s.cursor;
  const local = mode === "auto" && !!s.pointer && !!shape?.pixels;
  const remote = mode === "host" && !!shape?.pixels;
  // A fully transparent cursor is legitimate for games with an in-frame
  // pointer. Only Host and Hidden honor that in control mode.
  screenCanvas.classList.toggle("remote-cursor", local || mode === "hidden" ||
    (mode === "host" && !!shape));
  $("surface").classList.toggle("local-cursor", local);
  c.hidden = !local && !remote;
  if (local) {
    c.style.left = c.style.top = c.style.width = c.style.height = "";
    moveLocalCursor(s, screenCanvas.getBoundingClientRect());
  } else if (remote) {
    c.style.transform = "";
    c.style.left = 100 * (shape.x - shape.hotX) / shape.width + "%";
    c.style.top = 100 * (shape.y - shape.hotY) / shape.height + "%";
    c.style.width = 100 * c.width / shape.width + "%";
    c.style.height = 100 * c.height / shape.height + "%";
  }
}

function trackPointer(event, rect) {
  const s = session;
  if (!s || !controlling()) return;
  const inside = event.clientX >= rect.left && event.clientX < rect.right &&
                 event.clientY >= rect.top && event.clientY < rect.bottom;
  const wasInside = !!s.pointer;
  s.pointer = inside ? {x:event.clientX, y:event.clientY} : null;
  if ($("cursor-mode").value !== "auto") return;
  if (wasInside !== inside) renderCursor(s);
  else if (inside && s.cursor?.pixels) moveLocalCursor(s, rect);
}

function leaveSurface() {
  if (!session?.pointer) return;
  session.pointer = null;
  renderCursor(session);
}

// Binary tag 4 carries source-pixel coordinates, optionally followed by a
// new bitmap and hotspot. Keep the latest host position even in local mode.
function updateCursor(s, packet) {
  if (s.paused || packet.byteLength < 9) {
    s.cursor = null;
    $("cursor-details").textContent = "No image";
    $("cursor-details").title = "The host pointer is outside the source or unavailable";
    return renderCursor(s);
  }
  const c = cursorCanvas;
  const data = new DataView(packet, 1);
  const x = data.getUint16(0), y = data.getUint16(2);
  const width = data.getUint16(4), height = data.getUint16(6);
  if (!width || !height) return;
  if (data.byteLength >= 16) {
    const w = data.getUint16(8), h = data.getUint16(10);
    if (!w || !h || data.byteLength !== 16 + 4 * w * h) return;
    c.width = w;
    c.height = h;
    const hotX = data.getUint16(12), hotY = data.getUint16(14);
    const rgba = new Uint8ClampedArray(packet, 17);
    let pixels = 0;
    for (let i = 3; i < rgba.length; i += 4) if (rgba[i]) pixels++;
    s.cursor = {hotX, hotY, pixels};
    c.getContext("2d").putImageData(new ImageData(rgba, w, h), 0, 0);
    $("cursor-details").textContent = pixels ? `${w} × ${h}` : "Transparent";
    $("cursor-details").title = `Host image ${w} × ${h} · Hotspot (${hotX}, ${hotY}) · ${pixels} visible pixels`;
  }
  if (!s.cursor) return;
  Object.assign(s.cursor, {x, y, width, height});
  if (data.byteLength !== 8 || !controlling() || $("cursor-mode").value === "host") renderCursor(s);
}

$("cursor-mode").onchange = () => {
  if (!session) return;
  renderCursor(session);
  if (controlling()) focusKeyboard();
};

function paint(s, frame) {
  try {
    if (s !== session) return;
    if (!s.paused) {
      const w = frame.displayWidth || frame.width, h = frame.displayHeight || frame.height;
      if (screenCanvas.width !== w || screenCanvas.height !== h || screenCanvas.hidden) {
        screenCanvas.width = w;
        screenCanvas.height = h;
        screenCanvas.hidden = false;
        $("surface").hidden = false;
        $("message").hidden = true;
        $("control").disabled = viewOnly;
        $("detach").disabled = false;
        $("sound").disabled = !supportsAudio;
        $("hud").hidden = $("hud-btn").getAttribute("aria-pressed") !== "true";
        $("apps-btn").disabled = false;
        fit();
      }
      context.drawImage(frame, 0, 0);
      // Multiple canvas draws before one browser paint replace earlier frames.
      if (s.repaint) s.replaced++;
      else {
        s.paintWindow = screenCanvas.ownerDocument.defaultView;
        s.repaint = s.paintWindow.requestAnimationFrame(() => { s.repaint = 0; s.frames++; });
      }
    }
  } finally {
    frame.close();
    if (s === session) send("ack");
  }
}

function stats(s) {
  if (s !== session || screenCanvas.hidden) return;
  const now = performance.now(), elapsed = now - s.last;
  const rate = Math.round(s.frames * 1000 / elapsed);
  const bandwidth = (s.bytes * 8 / elapsed / 1000).toFixed(2) + " Mbps";
  const size = screenCanvas.width + " × " + screenCanvas.height;
  $("stats").textContent = [s.codec, size, rate + " fps", bandwidth].join("  ·  ");
  $("hud-source").textContent = s.codec + " · " + size;
  $("hud-rate").textContent = bandwidth;
  $("hud-fps").textContent = rate + " fps";
  const camera = sharing.get("camera");
  if (camera?.reader) {
    const seconds = (now - camera.last) / 1000;
    const upload = (camera.bytes * 8 / seconds / 1e6).toFixed(2) + " Mbps";
    $("hud-camera").querySelector("strong").textContent = upload;
    $("camera-live").textContent = Math.round(camera.frames / seconds) + " fps · " + upload;
    camera.bytes = camera.frames = 0;
    camera.last = now;
  }
  $("hud-drops").textContent = s.replaced + s.skipped;
  $("hud-breakdown").textContent = (supportsMetrics ? s.skipped + " host" : "Host unavailable") +
    " · " + s.replaced + " browser · this stream";
  s.last = now;
  s.frames = s.bytes = 0;
}

$("hud-btn").onclick = () => {
  const active = $("hud-btn").getAttribute("aria-pressed") !== "true";
  $("hud-btn").setAttribute("aria-pressed", active);
  $("hud").hidden = !active || screenCanvas.hidden;
  if (controlling()) focusKeyboard();
};

const volume = $("volume");
const volumeControl = $("volume-control");
try {
  const saved = localStorage.getItem("xshare-volume");
  if (saved !== null && /^\d{1,3}$/.test(saved) && Number(saved) <= 100) volume.value = saved;
} catch { /* Storage can be disabled. Keep the in-page setting. */ }

function updateVolume() {
  const label = volume.value + "%";
  $("volume-level").value = label;
  volume.setAttribute("aria-valuetext", label);
  const sound = session?.sound;
  if (!sound) return;
  // Ramp the shared output so changes also affect already scheduled audio.
  const gain = sound.master.gain, now = sound.ctx.currentTime;
  const current = gain.value;
  gain.cancelScheduledValues(now);
  gain.setValueAtTime(current, now);
  gain.linearRampToValueAtTime(volume.valueAsNumber / 100, now + .015);
}
updateVolume();
volume.oninput = updateVolume;
volume.onchange = () => {
  try { localStorage.setItem("xshare-volume", volume.value); } catch { /* Optional preference. */ }
};
volume.onpointerup = () => {
  if (controlling()) focusKeyboard();
  else volume.blur();
};

function soundButton(active, waiting = false) {
  const app = selected?.kind === "window";
  const label = app ? "App sound" : "Desktop sound";
  $("sound").setAttribute("aria-pressed", active);
  volumeControl.hidden = !active;
  $("sound").querySelector("span").textContent = waiting ? "Waiting for audio" : label;
  $("sound").title = !supportsAudio ? "Audio unavailable on this server or browser" :
    active ? "Stop streaming sound" : app ? "Listen to this application's playback, including shared tabs or windows" :
    "Listen to the desktop's default audio output";
}

function stopSound(s, error = "") {
  const sound = s.sound;
  if (!sound) return;
  s.sound = null;
  for (const track of sound.tracks.values())
    if (track.decoder.state !== "closed") track.decoder.close();
  sound.ctx.close();
  if (session === s) {
    send("audio-off");
    soundButton(false);
    if (error) notice(error);
  }
}

$("sound").onclick = async () => {
  const s = session;
  if (!s || !supportsAudio) return;
  if (controlling()) focusKeyboard();
  if (s.sound) return stopSound(s);
  try {
    const ctx = new AudioContext({latencyHint:"interactive"});
    const master = ctx.createGain();
    master.gain.value = volume.valueAsNumber / 100;
    master.connect(ctx.destination);
    s.sound = {ctx, master, tracks:new Map()};
    soundButton(true, true);
    await ctx.resume();
    if (session === s && s.sound?.ctx === ctx) send("audio-on");
  } catch {
    stopSound(s);
    notice("Chrome could not start audio playback.");
  }
};

// Each app playback stream has an independent Opus decoder. Web Audio mixes
// them at the destination. Bound the queue so a network stall cannot build lag.
function playAudio(s, packet) {
  const sound = s.sound;
  if (!sound || packet.byteLength < 5) return;
  const {ctx, tracks} = sound;
  const id = new DataView(packet).getUint32(1);
  let track = tracks.get(id);
  if (packet.byteLength === 5) {
    if (track) track.decoder.close();
    tracks.delete(id);
    return;
  }
  const error = () => {
    if (s.sound === sound) stopSound(s, "Chrome could not decode the audio stream.");
  };
  try {
    if (!track) {
      track = {next:0, timestamp:0};
      track.decoder = new AudioDecoder({error, output: frame => {
        try {
          if (s.sound !== sound || track.next > ctx.currentTime + .2) return;
          const buffer = ctx.createBuffer(frame.numberOfChannels, frame.numberOfFrames, frame.sampleRate);
          for (let i=0; i<frame.numberOfChannels; ++i)
            frame.copyTo(buffer.getChannelData(i), {planeIndex:i, format:"f32-planar"});
          const src = ctx.createBufferSource();
          src.buffer = buffer;
          src.connect(sound.master);
          if (track.next < ctx.currentTime) track.next = ctx.currentTime + .05;
          src.start(track.next);
          track.next += buffer.duration;
        } finally { frame.close(); }
      }});
      tracks.set(id, track);
      track.decoder.configure({codec:"opus", sampleRate:48000, numberOfChannels:2});
    }
    if (track.decoder.decodeQueueSize < 10)
      track.decoder.decode(new EncodedAudioChunk({type:"key", timestamp:track.timestamp, data:new Uint8Array(packet,5)}));
    track.timestamp += 20000;
  } catch { error(); }
}

// Browser inputs are opt-in for each stream. Only a local button click can
// request permission. Host replies can only start a previously approved track.
const sharing = new Map();
const deviceNames = {microphone:"Xshare Microphone", camera:"Xshare Camera"};
const cameraSize = $("camera-size"), cameraFps = $("camera-fps"), cameraBitrate = $("camera-bitrate");
function cameraConfig() {
  const [width, height] = cameraSize.value.split("x").map(Number);
  const framerate = +cameraFps.value;
  const automatic = {240:250, 480:800, 720:1800, 1080:3500}[height] * (framerate === 30 ? 1.5 : 1);
  cameraBitrate.options[0].textContent = "Auto · " + (automatic / 1000) + " Mbps";
  return {codec:"vp8", width, height, framerate, latencyMode:"realtime",
    bitrateMode:"constant", bitrate:(+cameraBitrate.value || automatic) * 1000};
}
for (const select of [cameraSize, cameraFps, cameraBitrate]) {
  try {
    const saved = localStorage.getItem("xshare-" + select.id);
    if (Array.from(select.options).some(o => o.value === saved)) select.value = saved;
  } catch { /* Optional preference. */ }
  select.onchange = () => {
    try { localStorage.setItem("xshare-" + select.id, select.value); } catch { /* Optional preference. */ }
    const config = cameraConfig(), device = sharing.get("camera");
    if (select === cameraBitrate && device?.video) {
      device.video = config;
      if (device.encoder) {
        device.encoder.configure(config);
        device.nextKey = 0;
      }
    }
  };
}
cameraConfig();
function configureDevices(allowed, vp8) {
  $("devices").hidden = !allowed.length;
  for (const name of Object.keys(deviceNames)) {
    const button = $(name);
    button.hidden = !allowed.includes(name);
    button.disabled = !navigator.mediaDevices?.getUserMedia || !window.MediaStreamTrackProcessor ||
      (name === "microphone" ? !window.AudioEncoder : !window.OffscreenCanvas);
    updateDevice(name);
  }
  $("camera-tools").hidden = $("camera").hidden;
  $("camera-menu").hidden = !vp8 || !window.VideoEncoder || !$("camera-settings").showPopover;
}
function updateDevice(name) {
  const device = sharing.get(name), button = $(name);
  button.setAttribute("aria-pressed", !!device?.reader);
  button.setAttribute("aria-busy", !!device && !device.reader);
  button.title = button.disabled ? "Use Chrome over HTTPS or localhost" :
    device?.reader ? "Stop sharing " + name : device ? "Cancel sharing " + name :
    "Share this device’s " + name + " with apps on the host";
  if (name === "camera") {
    cameraSize.disabled = cameraFps.disabled = !!device;
    $("hud-camera").hidden = !device?.reader;
    $("hud-camera").querySelector("strong").textContent = "—";
    $("camera-live").classList.toggle("live", !!device?.reader);
    $("camera-live").textContent = device?.reader ? "Live" : device ? "Starting…" : "Off";
    $("camera-hint").textContent = device ?
      "Bitrate updates live. Stop sharing to change resolution or frame rate." :
      "Auto picks a bitrate for this size and frame rate. Settings are saved on this browser.";
  }
  updateTabLabel();
}
function stopDevice(device, reason = "") {
  if (sharing.get(device.name) !== device) return;
  sharing.delete(device.name);
  device.track?.stop();
  device.reader?.cancel().catch(() => {});
  if (device.encoder?.state === "configured") device.encoder.close();
  if (device.track) send(device.name + "-off");
  updateDevice(device.name);
  if ($("notice").textContent === device.notice) $("notice").hidden = true;
  if (reason) notice(reason);
}
for (const name of Object.keys(deviceNames)) {
  $(name).onclick = async () => {
    if (!controlling()) return;
    focusKeyboard();
    if (sharing.has(name)) return stopDevice(sharing.get(name));
    const device = {name, ws:session.ws};
    if (name === "camera" && !$("camera-menu").hidden) device.video = cameraConfig();
    sharing.set(name, device);
    updateDevice(name);
    try {
      const {width, height, framerate} = device.video || {width:640, height:480, framerate:15};
      const stream = await navigator.mediaDevices.getUserMedia(name === "microphone" ?
        {audio:{channelCount:1, sampleRate:48000, echoCancellation:true}} :
        {video:{width, height, frameRate:{ideal:framerate, max:framerate}}});
      const [track] = stream.getTracks();
      // The permission prompt may outlive the session or a second click.
      if (sharing.get(name) !== device) return track.stop();
      device.track = track;
      track.onended = () => stopDevice(device, deviceNames[name] + " disconnected.");
      updateDevice(name);
      send(device.video ? `camera-on vp8 ${width}x${height} ${framerate}` : name + "-on");
    } catch (error) {
      stopDevice(device, error.name === "NotAllowedError" ?
        "Check your browser’s " + name + " permission." : "Cannot open the local " + name + ".");
    }
  };
}
function deviceStatus(text) {
  const [name, status, output] = text.split("-");
  const device = sharing.get(name);
  if (!device?.track) return;
  if (status !== "ready") return stopDevice(device, status === "busy" ?
    deviceNames[name] + " is in use by another viewer." : "Cannot create " + deviceNames[name] + ". Check PipeWire on the host.");
  if (!device.reader) forwardDevice(device, output);
}
function devicePacket(device, tag, data) {
  if (sharing.get(device.name) !== device || device.ws.readyState !== WebSocket.OPEN ||
      device.ws.bufferedAmount > 128 * 1024 || data.byteLength > 1024 * 1024) return false;
  const packet = new Uint8Array(1 + data.byteLength);
  packet[0] = tag;
  if (data.copyTo) data.copyTo(packet.subarray(1));
  else packet.set(new Uint8Array(data), 1);
  device.ws.send(packet);
  if (tag === 9) {
    device.bytes += data.byteLength;
    device.frames++;
  }
  return true;
}
function startCameraEncoder(device, error) {
  device.nextKey = 0;
  device.encoder = new VideoEncoder({error, output:chunk => {
    if (device.waitForKey && chunk.type !== "key") return;
    device.waitForKey = !devicePacket(device, 9, chunk);
    if (device.waitForKey) device.nextKey = 0;
  }});
  device.encoder.configure(device.video);
}
async function cameraFrame(device, frame) {
  if (device.ws.bufferedAmount > 128 * 1024 || device.encoder?.encodeQueueSize >= 2) return;
  const {width, height} = device.video || {width:640, height:480};
  // Pass matching camera frames straight to WebCodecs. Fit other sensor
  // sizes into the advertised output without stretching the image.
  let scaled;
  if (!device.video || frame.displayWidth !== width || frame.displayHeight !== height) {
    device.canvas ??= new OffscreenCanvas(width, height);
    const ctx = device.canvas.getContext("2d", {alpha:false});
    const scale = Math.min(width / frame.displayWidth, height / frame.displayHeight);
    const w = frame.displayWidth * scale, h = frame.displayHeight * scale;
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(frame, (width-w)/2, (height-h)/2, w, h);
    if (!device.video) {
      const jpeg = await device.canvas.convertToBlob({type:"image/jpeg", quality:.74});
      if (jpeg.size <= 256 * 1024) devicePacket(device, 9, await jpeg.arrayBuffer());
      return;
    }
    scaled = new VideoFrame(device.canvas, {timestamp:frame.timestamp});
  }
  try {
    const keyFrame = frame.timestamp >= device.nextKey;
    if (keyFrame) device.nextKey = frame.timestamp + 1000000;
    device.encoder.encode(scaled || frame, {keyFrame});
  } finally { scaled?.close(); }
}
async function forwardDevice(device, output) {
  const {name, track} = device;
  const failed = () => stopDevice(device, "Cannot forward this " + name + ".");
  try {
    device.reader = new MediaStreamTrackProcessor({track, maxBufferSize:1}).readable.getReader();
    if (device.video) startCameraEncoder(device, failed);
    device.bytes = device.frames = 0;
    device.last = performance.now();
    updateDevice(name);
    device.notice = output === "v4l2" ?
      "Sharing camera. Select Xshare V4L2 in Chrome or Xshare Video in OBS." :
      "Sharing with host apps. Select " + deviceNames[name] + " in the app.";
    if (output === "pending") device.notice =
      "A host app still has the old camera size open. Close its V4L2 source. Xshare will retry.";
    notice(device.notice);
    while (sharing.get(name) === device) {
      const {done, value:frame} = await device.reader.read();
      if (done) break;
      try {
        if (name === "camera") {
          await cameraFrame(device, frame);
        } else {
          if (!device.encoder) {
            device.encoder = new AudioEncoder({output:chunk => devicePacket(device, 8, chunk), error:failed});
            device.encoder.configure({codec:"opus", bitrate:32000, sampleRate:frame.sampleRate,
              numberOfChannels:frame.numberOfChannels});
          }
          if (device.encoder.encodeQueueSize < 6) device.encoder.encode(frame);
        }
      } finally { frame.close(); }
    }
    stopDevice(device);
  } catch { failed(); }
}

// Annex B puts the stream's actual profile, constraints and level in its SPS.
function codecName(data) {
  for (let i = 0; i + 6 < data.length; i++) {
    if (data[i] === 0 && data[i+1] === 0 && data[i+2] === 1 && (data[i+3] & 31) === 7) {
      return "avc1." + Array.from(data.subarray(i+4, i+7), b => b.toString(16).padStart(2, "0")).join("");
    }
  }
  return "avc1.64002a";
}

// Capture stops after three unacknowledged pictures. Account for discarded
// frames too, including those abandoned when a resize replaces the decoder.
function discardFrames(s, count) {
  s.replaced += count;
  for (let i = 0; i < count; ++i) send("ack");
}
function resetDecoder(s) {
  s.decodeWindow?.clearTimeout(s.decodeTimer);
  const decoder = s.decoder;
  s.decoder = null;
  if (decoder && decoder.state !== "closed") decoder.close();
  if (s === session) discardFrames(s, s.decoding.length);
  s.decoding = [];
}
function recoverVideo(s) {
  if (s !== session || s.jpeg) return;
  // Retry on a fresh keyframe, then fall back without replacing the socket,
  // losing control or interrupting playback. Request before returning credits.
  if (s.softwareDecode) {
    s.jpeg = true;
    send("video-jpeg");
    notice("H.264 decoding stopped. Using JPEG.");
  } else {
    s.softwareDecode = true;
    send("video-refresh");
  }
  resetDecoder(s);
}
function watchDecoder(s) {
  s.decodeWindow?.clearTimeout(s.decodeTimer);
  // A static desktop may legitimately send nothing for hours. Start the
  // timeout only when the browser has actually accepted an encoded frame.
  if (!s.decoding.length) return;
  s.decodeWindow = stageWindow;
  s.decodeTimer = stageWindow.setTimeout(() => recoverVideo(s), 1500);
}
function decoded(s, decoder, frame) {
  if (s !== session || decoder !== s.decoder) return frame.close();
  // Both encoders disable B frames, so earlier timestamps have been skipped.
  const skipped = s.decoding.indexOf(frame.timestamp);
  if (skipped < 0) return frame.close();
  s.decoding.splice(0, skipped + 1);
  discardFrames(s, skipped);
  watchDecoder(s);
  paint(s, frame);
}
function decode(s, bytes) {
  const tag = bytes[0], data = bytes.subarray(1);
  s.paused = false;
  if ((tag & 127) === 3) {
    if (s.decoder) resetDecoder(s);
    s.codec = "JPEG";
    s.queue = s.queue.then(async () => {
      if (s !== session) return;
      paint(s, await createImageBitmap(new Blob([data], {type: "image/jpeg"})));
    }).catch(() => { if (s === session) s.ws.close(); });
    return;
  }
  const keyframe = !!(tag & 128);
  if (s.jpeg || (!keyframe && !s.decoder)) return discardFrames(s, 1);
  s.codec = (tag & 127) === 1 ? "H.264 / NVENC" : "H.264 / CPU";
  s.timestamp = Math.max(s.timestamp + 1, Math.round(performance.now() * 1000));
  s.decoding.push(s.timestamp);
  try {
    if (!s.decoder) {
      const decoder = new VideoDecoder({
        output: frame => decoded(s, decoder, frame),
        error: () => { if (s.decoder === decoder) recoverVideo(s); }
      });
      s.decoder = decoder;
      decoder.configure({codec: codecName(data), optimizeForLatency: true,
        hardwareAcceleration: s.softwareDecode ? "prefer-software" : "no-preference"});
    }
    s.decoder.decode(new EncodedVideoChunk({type: keyframe ? "key" : "delta",
      timestamp: s.timestamp, data}));
    if (s.decoding.length === 1) watchDecoder(s);
  } catch { recoverVideo(s); }
}

function connect() {
  cleanup();
  message("Connecting…");
  const jpeg = !("VideoDecoder" in window);
  const ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/stream");
  const s = session = {ws, bytes: 0, frames: 0, skipped: 0, replaced: 0,
    jpeg, decoding: [], timestamp: 0, queue: Promise.resolve(), last: performance.now()};
  soundButton(false);
  for (const id of ["hud-source", "hud-rate", "hud-fps", "hud-drops", "hud-breakdown"]) $(id).textContent = "—";
  $("cursor-details").textContent = "No image";
  $("cursor-details").title = "";
  s.timer = setInterval(() => stats(s), 1000);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => {
    if (session !== s) return;
    ws.send(JSON.stringify({token: key, id: selected.id, fps: +$("rate").value, height: +$("quality").value, jpeg, cursor:true, metrics:true}));
  };
  ws.onmessage = event => {
    if (session !== s) return;
    if (typeof event.data !== "string") {
      const bytes = new Uint8Array(event.data);
      if (bytes[0] === 6 || bytes[0] === 7)
        return receiveClipboard(bytes.subarray(1), bytes[0] === 7);
      s.bytes += bytes.byteLength;
      if (bytes[0] === 4) updateCursor(s, event.data);
      else if (bytes[0] === 5) playAudio(s, event.data);
      else decode(s, bytes);
    }
    else if (/^(microphone|camera)-/.test(event.data)) deviceStatus(event.data);
    else if (event.data === "video-reset") resetDecoder(s);
    else if (event.data.startsWith("skipped ")) s.skipped = Number(event.data.slice(8));
    else if (event.data === "clipboard-unavailable") notice("Could not transfer the clipboard. Use text or a PNG up to 32 MiB.");
    else if (event.data === "audio-unavailable") stopSound(s, "Cannot capture playback for this source.");
    else if (event.data.startsWith("audio-") && s.sound) soundButton(true, event.data === "audio-waiting");
    else if (event.data === "paused") {
      s.paused = true;
      resetDecoder(s);
      stopSound(s);
      setControl(false);
      message("This window is minimized or on another workspace.", viewOnly ? "" : "Show on desktop");
    } else if (event.data === "blocked") {
      setControl(false);
      showControls(true);
      notice("Input paused. Enable Control to bring this window forward.");
    } else if (event.data === "unmapped") {
      notice("The desktop couldn't enter this character.");
    }
  };
  ws.onclose = event => {
    if (s !== session) return;
    cleanup();
    if (document.fullscreenElement) document.exitFullscreen();
    if (event.code === 4001) return logout("Session ended. Please sign in again.");
    message(event.code === 1000 ? "This window has closed." : "Stream unavailable. Check the source or connection.", "Reconnect");
  };
}

function openSource(item, fromDisplay = null) {
  ++loading;
  stopPreviews();
  closeChooser();
  selected = item;
  $("cursor-mode").value = "auto";
  previousDisplay = fromDisplay;
  $("apps-btn").hidden = item.kind !== "monitor";
  $("display-btn").hidden = !fromDisplay;
  if (fromDisplay) {
    $("display-btn").querySelector("span").textContent = fromDisplay.name;
    $("display-btn").title = "Return to " + fromDisplay.name;
    $("display-btn").setAttribute("aria-label", $("display-btn").title);
  }
  $("current").textContent = item.name;
  $("control").hidden = viewOnly;
  page("viewer");
  connect();
}
$("back-btn").onclick = () => {
  if (document.fullscreenElement) document.exitFullscreen();
  cleanup();
  message("");
  selected = null;
  previousDisplay = null;
  page("picker");
  refresh();
};
$("display-btn").onclick = () => openSource(previousDisplay);
$("control").onclick = () => {
  closeChooser();
  setControl(!controlling());
};
$("retry").onclick = async () => {
  if (session?.paused && !viewOnly) {
    try { await api("restore/" + selected.id, {method: "POST"}); }
    catch { notice("Could not restore this window."); }
  } else connect();
};
$("quality").onchange = $("rate").onchange = () => connect();
$("fullscreen").onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await viewer.requestFullscreen();
    if (controlling()) focusKeyboard();
  } catch { notice("Full screen is unavailable."); }
};

// Keep one decoder, WebSocket and keyboard state. The browser owns the frame
// of the floating window. Neither the URL nor the new document needs a key.
let detached = null;
const viewer = $("viewer");
const toolbarTab = $("toolbar-tab");
// Save a fraction of the available travel so both ends stay reachable at any width.
let tabPosition = .5, tabDrag = null, tabMoved = false;
function positionTab(position) {
  tabPosition = Math.max(0, Math.min(1, position));
  toolbarTab.style.setProperty("--tab-position", tabPosition * 100 + "%");
}
function saveTabPosition() {
  try { localStorage.setItem("xshare-tab-position", tabPosition); } catch { /* Optional preference. */ }
}
try {
  const saved = localStorage.getItem("xshare-tab-position");
  if (saved !== null && Number.isFinite(+saved)) positionTab(+saved);
} catch { /* Keep the centered default. */ }

toolbarTab.onpointerdown = event => {
  if (!event.isPrimary || event.button !== 0) return;
  toolbarTab.setPointerCapture(event.pointerId);
  tabDrag = {id:event.pointerId, x:event.clientX, position:tabPosition};
  tabMoved = false;
};
toolbarTab.onpointermove = event => {
  if (event.pointerId !== tabDrag?.id) return;
  const delta = event.clientX - tabDrag.x;
  if (!tabMoved && Math.abs(delta) < 4) return;
  tabMoved = true;
  const travel = viewer.clientWidth - toolbarTab.offsetWidth;
  if (travel > 0) positionTab(tabDrag.position + delta / travel);
};
toolbarTab.onlostpointercapture = event => {
  if (event.pointerId !== tabDrag?.id) return;
  tabDrag = null;
  if (tabMoved) {
    saveTabPosition();
    if (controlling()) focusKeyboard();
  }
};
toolbarTab.onkeydown = event => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  positionTab(tabPosition + (event.key === "ArrowLeft" ? -.05 : .05));
  saveTabPosition();
};
function showControls(open) {
  $("bar").hidden = $("info").hidden = !open;
  toolbarTab.setAttribute("aria-expanded", open);
  updateTabLabel();
}
function updateTabLabel() {
  const action = $("bar").hidden ? "Show controls" : "Hide controls";
  const active = [...sharing.values()].filter(device => device.track).map(device => device.name);
  const label = active.length ? action + " · Sharing " + active.join(" and ") : action;
  toolbarTab.classList.toggle("sharing", active.length > 0);
  toolbarTab.setAttribute("aria-label", label);
  toolbarTab.title = label + " · Drag left or right to move";
}
toolbarTab.onclick = event => {
  if (event.detail && tabMoved) return; // A drag also generates a pointer click.
  showControls($("bar").hidden);
  if ($("bar").hidden && controlling()) focusKeyboard();
};
function compactMode() {
  const full = !!document.fullscreenElement;
  if (!full) unlockKeys();
  $("lock-keys").hidden = !full || !navigator.keyboard?.lock;
  const compact = full || !!detached || matchMedia("(display-mode: standalone)").matches;
  viewer.classList.toggle("compact", compact);
  toolbarTab.hidden = !compact;
  showControls(!compact);
  $("fullscreen").hidden = !!detached;
  $("fullscreen").title = full ? "Exit full screen" : "Full screen";
  $("fullscreen").setAttribute("aria-label", $("fullscreen").title);
  $("detach").hidden = full;
  $("detach").title = detached ? "Bring back to Xshare" : "Detach to a separate window";
  $("detach").setAttribute("aria-label", detached ? "Reattach" : "Detach");
  $("detach").querySelector("use").setAttribute("href", detached ? "#back" : "#detach-icon");
}
document.addEventListener("fullscreenchange", compactMode);

function moveViewer(doc) {
  releaseInputs();
  if (session?.repaint) {
    session.paintWindow.cancelAnimationFrame(session.repaint);
    session.repaint = 0;
  }
  doc.body.append(viewer);
  compactMode();
  observeStage();
  if (session?.decoding.length) watchDecoder(session);
  if (controlling()) focusKeyboard();
}
function attachViewer() {
  if (!detached) return;
  const win = detached;
  detached = null;
  $("detached").hidden = true;
  moveViewer(document);
  win.close();
}
$("return").onclick = attachViewer;
$("detach").onclick = async () => {
  if (detached) return attachViewer();
  const current = session;
  const size = {width: $("surface").clientWidth, height: $("surface").clientHeight};
  let win;
  try {
    if (window.documentPictureInPicture) {
      win = await window.documentPictureInPicture.requestWindow(size);
    } else {
      win = window.open("", "_blank", `popup,width=${size.width},height=${size.height}`);
      if (!win) throw new Error();
      win.opener = null;
      win.sessionStorage.removeItem("xshare");
    }
    // Measure the styled stage on the first observation. An unstyled popup
    // would send a spurious intermediate size to the host.
    const sheet = document.querySelector('link[rel="stylesheet"]').cloneNode();
    await new Promise((resolve, reject) => {
      sheet.onload = resolve;
      sheet.onerror = reject;
      win.addEventListener("pagehide", reject, {once:true});
      win.document.head.append(sheet);
    });
    if (current !== session || detached || win.closed) return win.close();
    closeChooser();
    win.document.body.append(document.querySelector(".symbols").cloneNode(true));
    win.document.title = $("detached-name").textContent = selected.name;
    win.addEventListener("pagehide", () => {
      if (win === detached) attachViewer();
    }, {once:true});
    win.addEventListener("blur", releaseInputs);
    detached = win;
    $("detached").hidden = false;
    moveViewer(win.document);
  } catch {
    if (detached === win) attachViewer();
    else win?.close();
    notice("Could not detach. Allow pop-ups or use full screen.");
  }
};

// Display switcher. Keep the stream live while browsing and never send a
// selection click to the host. A source change always starts in view-only mode.
function closeChooser() {
  if (!chooser) return;
  chooser.request.abort();
  chooser = null;
  $("apps-btn").setAttribute("aria-expanded", "false");
  $("app-switcher").hidden = $("pick-layer").hidden = $("pick-bar").hidden = true;
  $("app-list").replaceChildren();
  if (controlling()) focusKeyboard();
}

async function chooseWindow(item) {
  const state = chooser;
  if (!state || state.busy) return;
  state.busy = true;
  const {signal} = state.request;
  try {
    if (!item.visible) {
      if (viewOnly) return;
      $("app-status").textContent = "Restoring window…";
      await api("restore/" + item.id, {method: "POST", signal});
      await new Promise(resolve => setTimeout(resolve, 450));
    }
    const data = await (await api("sources", {signal})).json();
    if (chooser !== state) return;
    const target = data.items.find(w => w.id === item.id && w.visible);
    if (!target) throw new Error("Window unavailable");
    openSource(target, selected);
  } catch {
    if (chooser !== state) return;
    closeChooser();
    notice("That window is unavailable. Reopen Apps to refresh the list.");
  }
}

function showApps() {
  const query = $("app-search").value.trim().toLowerCase();
  const matches = chooser.windows.filter(w => [w.app, w.name, w.display].join(" ").toLowerCase().includes(query));
  $("app-list").replaceChildren();
  $("app-status").textContent = matches.length ? "" : "No matching windows.";
  for (const w of matches) {
    const row = document.createElement("button");
    const text = document.createElement("div");
    const name = document.createElement("strong");
    const label = document.createElement("small");
    name.textContent = w.name;
    label.textContent = description(w);
    row.title = w.name;
    row.disabled = !w.visible && viewOnly;
    row.onclick = () => chooseWindow(w);
    text.append(name, label);
    row.append($("apps-btn").querySelector("svg").cloneNode(true), text);
    $("app-list").append(row);
  }
}

$("apps-btn").onclick = async () => {
  if (chooser) return closeChooser();
  if (!toolbarTab.hidden) showControls(false);
  releaseInputs();
  const state = chooser = {request: new AbortController(), windows: []};
  $("apps-btn").setAttribute("aria-expanded", "true");
  $("app-switcher").hidden = false;
  $("app-search").value = "";
  $("app-search").focus();
  $("app-status").textContent = "Looking for windows…";
  $("pick-btn").disabled = true;
  try {
    const data = await (await api("sources?bounds=1", {signal: state.request.signal})).json();
    if (chooser !== state) return;
    labelDisplays(data.items);
    state.display = data.items.find(i => i.id === selected.id);
    // The source list is in front-to-back X11 stacking order.
    state.windows = data.items.filter(i => i.kind === "window");
    $("pick-btn").disabled = state.display?.x == null || !state.windows.some(w => w.visible);
    showApps();
  } catch {
    if (chooser === state) $("app-status").textContent = "Could not load windows. Try reopening Apps.";
  }
};
$("app-search").oninput = showApps;
$("app-search").onkeydown = event => {
  if (event.key === "Enter") $("app-list").querySelector("button:enabled")?.click();
};
$("app-switcher").onclick = event => {
  if (event.target === $("app-switcher")) closeChooser();
};
$("pick-btn").onclick = () => {
  $("app-switcher").hidden = true;
  $("pick-layer").hidden = $("pick-bar").hidden = false;
  highlight(null);
  $("cancel-pick").focus({preventScroll: true});
};
$("cancel-pick").onclick = closeChooser;
viewer.addEventListener("keydown", event => {
  if (chooser && event.key === "Escape") {
    event.preventDefault();
    closeChooser();
  }
});
function targetAt(event) {
  const rect = $("pick-layer").getBoundingClientRect();
  const d = chooser.display;
  const x = d.x + (event.clientX - rect.left) * d.width / rect.width;
  const y = d.y + (event.clientY - rect.top) * d.height / rect.height;
  return chooser.windows.find(w => w.visible && x >= w.x && y >= w.y &&
    x < w.x + w.width && y < w.y + w.height);
}
function highlight(w) {
  const box = $("highlight");
  box.hidden = !w;
  $("pick-layer").classList.toggle("target", !!w);
  $("pick-bar").querySelector("span").textContent = w ? w.name : "Click a window";
  if (!w) return;
  const d = chooser.display;
  box.style.left = 100 * (w.x - d.x) / d.width + "%";
  box.style.top = 100 * (w.y - d.y) / d.height + "%";
  box.style.width = 100 * w.width / d.width + "%";
  box.style.height = 100 * w.height / d.height + "%";
}
$("pick-layer").onpointermove = event => highlight(targetAt(event));
$("pick-layer").onpointerleave = () => highlight(null);
$("pick-layer").onclick = event => {
  const target = targetAt(event);
  if (target) chooseWindow(target);
};

const clamp = f => Math.max(0, Math.min(65535, Math.floor(f * 65536)));
function pointer(event, button, down) {
  const rect = screenCanvas.getBoundingClientRect();
  trackPointer(event, rect);
  send(JSON.stringify(["ptr", clamp((event.clientX - rect.left) / rect.width),
    clamp((event.clientY - rect.top) / rect.height), button, down]));
}
screenCanvas.oncontextmenu = event => event.preventDefault();
screenCanvas.onpointerenter = event => trackPointer(event, screenCanvas.getBoundingClientRect());
screenCanvas.onpointerleave = leaveSurface;
screenCanvas.onpointermove = event => { if (controlling()) pointer(event, 0, false); };
screenCanvas.onpointerdown = screenCanvas.onpointerup = event => {
  if (!controlling()) return;
  event.preventDefault();
  const down = event.type === "pointerdown";
  if (down) {
    focusKeyboard();
    forwardModifiers();
    screenCanvas.setPointerCapture(event.pointerId);
  }
  pointer(event, [1, 2, 3, 8, 9][event.button] || 0, down);
};
screenCanvas.onwheel = event => {
  if (!controlling()) return;
  event.preventDefault();
  forwardModifiers();
  pointer(event, event.deltaY < 0 ? 4 : 5, true);
};

// Keep modifiers local until a shortcut, navigation key or mouse action needs
// them. In particular Windows can report Ctrl + right Alt before an AltGr key.
const modifiers = new Set(), forwarded = new Set();
let composing = false, lastComposition = null, deadKey = false;
function resetKeyboard() {
  modifiers.clear();
  forwarded.clear();
  composing = deadKey = false;
  lastComposition = null;
  clientText.value = "";
}
function releaseInputs() {
  copyingUntil = 0;
  resetKeyboard();
  send("release");
}
// Send complete chords through the same focus-checked path as physical keys.
// This also works when ChromeOS never delivers the keydown to the page.
$("send-keys").onchange = event => {
  const menu = event.currentTarget, value = menu.value;
  menu.selectedIndex = 0;
  if (!value || !controlling()) return;
  releaseInputs();
  const codes = value.split(" ");
  for (const code of codes) {
    const key = ["key", code, true];
    if (typedKeys && code.startsWith("Key")) key.push(code.slice(3).toLowerCase());
    send(JSON.stringify(key));
  }
  for (const code of codes.reverse()) send(JSON.stringify(["key", code, false]));
  focusKeyboard();
};

// Keyboard Lock is opt-in and only lasts for this full-screen control session.
let keyLock = null;
const lockNotice = "Keyboard locked. Hold Esc to leave full screen.";
function unlockKeys() {
  if (!keyLock) return;
  keyLock = null;
  navigator.keyboard.unlock();
  $("lock-keys").disabled = false;
  $("lock-keys").setAttribute("aria-pressed", false);
  $("lock-keys").textContent = "Lock keys";
  if ($("notice").textContent === lockNotice) $("notice").hidden = true;
}
$("lock-keys").onclick = async () => {
  if (!controlling() || document.fullscreenElement !== viewer) return;
  focusKeyboard();
  if (keyLock) return unlockKeys();
  const request = keyLock = {};
  $("lock-keys").disabled = true;
  try {
    await navigator.keyboard.lock();
    if (keyLock !== request) return;
    $("lock-keys").disabled = false;
    $("lock-keys").setAttribute("aria-pressed", true);
    $("lock-keys").textContent = "Unlock keys";
    notice(lockNotice);
  } catch {
    if (keyLock !== request) return;
    unlockKeys();
    notice("Keyboard lock unavailable. Use Send keys instead.");
  }
};
function forwardModifiers() {
  for (const code of modifiers) {
    if (forwarded.has(code)) continue;
    send(JSON.stringify(["key", code, true]));
    forwarded.add(code);
  }
}
function commitText(text) {
  clientText.value = "";
  deadKey = false;
  if (!text || !controlling() || clientText.ownerDocument.activeElement !== clientText) return;
  for (const code of modifiers) {
    if (forwarded.delete(code)) send(JSON.stringify(["key", code, false]));
  }
  const chars = [...text.normalize("NFC")];
  for (let i = 0; i < chars.length; i += 64)
    send(JSON.stringify(["text", chars.slice(i, i + 64).join("")]));
}
// Let the browser's native input method resolve dead keys and preedit text.
// Chrome may deliver the final input before or after compositionend.
clientText.oncompositionstart = () => { composing = true; };
clientText.oncompositionend = event => {
  if (!composing) return;
  composing = false;
  lastComposition = event.data;
  commitText(event.data);
};
// Chrome supplies the paste payload in the trusted paste event. No polling
// or background read permission is needed for either direction.
let sharingClipboard = false, copyingUntil = 0;
function setClipboard(on) {
  const available = supportsClipboard && controlling() && clientLayout && $("keyboard").value === "typed";
  sharingClipboard = available && on;
  copyingUntil = 0;
  $("clipboard").hidden = !available;
  $("clipboard").setAttribute("aria-pressed", sharingClipboard);
}
$("clipboard").onclick = () => {
  setClipboard(!sharingClipboard);
  if (sharingClipboard) notice("Clipboard on. Use Ctrl+C, Ctrl+X and Ctrl+V.");
  focusKeyboard();
};
async function receiveClipboard(bytes, image) {
  const doc = clientText.ownerDocument;
  if (!sharingClipboard || !controlling() || performance.now() > copyingUntil ||
      doc.activeElement !== clientText || !doc.hasFocus()) return;
  copyingUntil = 0;
  try {
    const win = doc.defaultView;
    if (image) {
      const png = new Blob([bytes], {type:"image/png"});
      await win.navigator.clipboard.write([new win.ClipboardItem({"image/png":png})]);
    } else {
      await win.navigator.clipboard.writeText(new TextDecoder("utf-8", {fatal:true}).decode(bytes));
    }
  } catch { notice("Could not copy. Check clipboard access in your browser."); }
}
clientText.ondrop = event => event.preventDefault();
clientText.onpaste = event => {
  event.preventDefault();
  if (!sharingClipboard || !controlling() || !event.isTrusted) return;
  copyingUntil = 0;
  const png = Array.from(event.clipboardData.files).find(file => file.type === "image/png");
  const text = png ? "" : event.clipboardData.getData("text/plain");
  const data = png || new Blob([text]);
  if (!data.size || text.includes("\0")) return notice("Paste plain text or a PNG image.");
  if (!clipboardLimit) {
    if (png || data.size > 65536) return notice("Update the host for images and larger transfers.");
    return send("paste " + text);
  }
  if (data.size > clipboardLimit) return notice("Clipboard limit is 32 MiB per transfer.");
  // Enqueue the header and all chunks together, before any subsequent keystrokes.
  send(JSON.stringify(["paste", png ? "png" : "text", data.size]));
  for (let offset = 0; offset < data.size; offset += 65536)
    send(data.slice(offset, offset + 65536));
};
clientText.oninput = event => {
  if (composing || event.isComposing) return;
  const text = event.data ?? clientText.value;
  clientText.value = "";
  if (text !== lastComposition) commitText(text);
  lastComposition = null;
};
clientText.onkeydown = event => {
  if (!controlling()) return;
  lastComposition = null;
  const {code, key} = event;
  if (/^(Control|Alt|Meta|Shift)(Left|Right)$/.test(code)) {
    modifiers.add(code);
    return;
  }
  if (key === "Dead") deadKey = true;
  if (key === "Dead" || key === "Process" || event.keyCode === 229 ||
      composing || event.isComposing || key === "CapsLock") return;
  const printable = [...key].length === 1;
  const altGr = event.getModifierState("AltGraph") ||
    (event.ctrlKey && event.altKey && modifiers.has("AltRight"));
  if (sharingClipboard && event.ctrlKey && !event.altKey && !event.metaKey &&
      !event.shiftKey && !altGr && !deadKey) {
    const shortcut = key.toLowerCase();
    if (shortcut === "v") return; // Let Chrome deliver the paste event.
    if (!event.repeat && (shortcut === "c" || shortcut === "x")) {
      copyingUntil = performance.now() + 30000;
      send("copy");
    }
  }
  if (printable && (deadKey || (!event.ctrlKey && !event.altKey && !event.metaKey))) return;
  event.preventDefault();
  if (printable && altGr) return commitText(key);
  deadKey = false;
  if (forwarded.has(code)) return;
  forwardModifiers();
  const message = ["key", code, true];
  if (printable) message.push(key);
  send(JSON.stringify(message));
  forwarded.add(code);
};
clientText.onkeyup = event => {
  modifiers.delete(event.code);
  if (forwarded.delete(event.code)) send(JSON.stringify(["key", event.code, false]));
};

// Physical keys and compatibility with gateways predating text input.
screenCanvas.onkeydown = screenCanvas.onkeyup = event => {
  if (!controlling()) return;
  event.preventDefault();
  const down = event.type === "keydown";
  const message = ["key", event.code, down];
  if (typedKeys && $("keyboard").value === "typed") {
    // Let the host choose its own level-three modifier for AltGr characters.
    if (event.key === "AltGraph") return;
    if (down && [...event.key].length === 1 && !event.code.startsWith("Numpad")) {
      message.push(event.key);
    }
  }
  if (!event.repeat || message.length === 4) send(JSON.stringify(message));
};
$("keyboard").onchange = () => {
  releaseInputs();
  setClipboard(false);
  if (controlling()) focusKeyboard();
};
clientText.onblur = screenCanvas.onblur = releaseInputs;
screenCanvas.onpointercancel = window.onblur = () => {
  leaveSurface();
  releaseInputs();
};
window.onpagehide = () => {
  cleanup();
  if (detached) detached.close();
};

async function start() {
  if (location.protocol === "https:") {
    try {
      const response = await fetch("/api/auth", {cache:"no-store", redirect:"error"});
      pam = response.ok && (await response.json()).pam === true;
    } catch { /* Key pairing remains available. */ }
  }
  if (key) refresh();
  else logout();
}
start();
