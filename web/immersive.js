/* 全屏沉浸模式：隐藏导航与标题栏，放大封面和歌词，控制栏在鼠标静止后自动收起。
   桌面外壳走 window.musicDock.setFullscreen（原生无边框全屏），浏览器走 Fullscreen API；
   两样都不可用时仍保留页面内的沉浸布局（窗口内全屏视觉）。 */

const fullscreenMode = {
  on: false,
  native: false,
  idleTimer: 0,
  pointerOnControls: false,
  lastActivity: 0,
};

const FULLSCREEN_IDLE_MS = 2600;

function isFullscreenMode() {
  return fullscreenMode.on;
}

function syncFullscreenUI() {
  const on = fullscreenMode.on;
  const button = document.querySelector("#playerFullscreen");
  if (button) {
    button.classList.toggle("is-on", on);
    button.replaceChildren(icon(on ? "collapse" : "expand"));
    const label = on ? "退出全屏 (Esc)" : "全屏模式 (F)";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", on ? "true" : "false");
  }
  const exit = document.querySelector("#fsExit");
  if (exit) exit.hidden = !on;
}

function armFullscreenIdle(delay = FULLSCREEN_IDLE_MS) {
  clearTimeout(fullscreenMode.idleTimer);
  fullscreenMode.idleTimer = 0;
  if (!fullscreenMode.on) return;
  fullscreenMode.idleTimer = setTimeout(() => {
    if (!fullscreenMode.on || fullscreenMode.pointerOnControls) return;
    // 弹窗 / 队列抽屉打开时不要收起控制栏，避免用户找不到按钮。
    if (document.body.classList.contains("modal-open") || document.body.classList.contains("drawer-open")) return;
    // 用键盘聚焦在控制栏上时不自动收起（鼠标点过的按钮不算）。
    const active = document.activeElement;
    if (active && active.matches && active.matches(":focus-visible") && active.closest(".player, .fs-exit")) return;
    document.body.classList.add("is-idle");
  }, delay);
}

/** 鼠标移动 / 按键 / 滚轮：唤出控制栏并重新计时。 */
function noteFullscreenActivity() {
  if (!fullscreenMode.on) return;
  document.body.classList.remove("is-idle");
  armFullscreenIdle();
}

function announceFullscreen() {
  toast("已进入全屏模式", "移动鼠标唤出控制栏 · 按 Esc 或 F 退出", "info", 3000);
}

function announceImmersiveFallback() {
  toast("已进入沉浸模式", "当前环境无法接管整个屏幕 · 鼠标静止后控制栏会自动收起，按 Esc 或 F 退出", "info", 3800);
}

function enterBrowserFullscreen() {
  const root = document.documentElement;
  if (document.fullscreenElement) {
    announceFullscreen();
    return;
  }
  if (typeof root.requestFullscreen !== "function") {
    announceImmersiveFallback();
    return;
  }
  let pending;
  try {
    pending = root.requestFullscreen({ navigationUI: "hide" });
  } catch {
    pending = null;
  }
  if (!pending || typeof pending.then !== "function") {
    announceImmersiveFallback();
    return;
  }
  pending.then(() => {
    if (!fullscreenMode.on) {
      // 请求还在路上时用户已经退出：把浏览器的系统全屏也退掉。
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      return;
    }
    announceFullscreen();
  }).catch(() => {
    if (fullscreenMode.on) announceImmersiveFallback();
  });
}

function enterFullscreenMode() {
  if (fullscreenMode.on) return;
  // 全屏模式就是「正在播放」的沉浸形态：从其它页面进入时先切过去。
  if (typeof switchView === "function") switchView("now");
  fullscreenMode.on = true;
  fullscreenMode.native = false;
  document.body.classList.remove("is-idle");
  document.body.classList.add("is-immersive");
  syncFullscreenUI();
  noteFullscreenActivity();
  const bridge = window.musicDock;
  if (bridge && typeof bridge.setFullscreen === "function") {
    bridge.setFullscreen(true).then((result) => {
      if (!fullscreenMode.on) {
        // 全屏请求返回前已经退出：确保原生窗口也退回去。
        if (result && result.on) bridge.setFullscreen(false).catch(() => {});
        return;
      }
      if (result && result.on) {
        fullscreenMode.native = true;
        announceFullscreen();
      } else {
        enterBrowserFullscreen();
      }
    }).catch((error) => {
      toast("全屏失败", error?.message || "无法切换到全屏，已保留沉浸布局。", "error");
      if (fullscreenMode.on) enterBrowserFullscreen();
    });
    return;
  }
  enterBrowserFullscreen();
}

function exitFullscreenMode() {
  if (!fullscreenMode.on) return;
  fullscreenMode.on = false;
  fullscreenMode.native = false;
  fullscreenMode.pointerOnControls = false;
  clearTimeout(fullscreenMode.idleTimer);
  fullscreenMode.idleTimer = 0;
  document.body.classList.remove("is-immersive", "is-idle");
  syncFullscreenUI();
  const bridge = window.musicDock;
  if (bridge && typeof bridge.setFullscreen === "function") {
    bridge.setFullscreen(false).catch(() => {});
  }
  if (document.fullscreenElement) {
    try {
      document.exitFullscreen().catch(() => {});
    } catch { /* 忽略 */ }
  }
}

function toggleFullscreenMode() {
  if (fullscreenMode.on) exitFullscreenMode();
  else enterFullscreenMode();
}

function initFullscreen() {
  const button = document.querySelector("#playerFullscreen");
  if (button) button.addEventListener("click", () => toggleFullscreenMode());
  const exit = document.querySelector("#fsExit");
  if (exit) exit.addEventListener("click", () => exitFullscreenMode());
  // 鼠标停在控制栏上时不自动收起。
  for (const node of [document.querySelector(".player"), exit]) {
    if (!node) continue;
    node.addEventListener("pointerenter", () => {
      fullscreenMode.pointerOnControls = true;
      noteFullscreenActivity();
    });
    node.addEventListener("pointerleave", () => {
      fullscreenMode.pointerOnControls = false;
      noteFullscreenActivity();
    });
  }
  const wake = () => noteFullscreenActivity();
  window.addEventListener("pointermove", wake, { passive: true });
  window.addEventListener("pointerdown", wake, { passive: true });
  window.addEventListener("wheel", wake, { passive: true });
  window.addEventListener("keydown", wake);
  // 浏览器全屏被系统退出（Esc / 切换窗口）时同步退出沉浸布局。
  document.addEventListener("fullscreenchange", () => {
    if (fullscreenMode.on && !fullscreenMode.native && !document.fullscreenElement) exitFullscreenMode();
  });
  // 原生外壳从其它途径退出全屏（如 Win+↓）时同步。
  window.addEventListener("mdFullscreen", (event) => {
    if (!fullscreenMode.on || !fullscreenMode.native) return;
    if (!event.detail?.on) exitFullscreenMode();
  });
  syncFullscreenUI();
}
