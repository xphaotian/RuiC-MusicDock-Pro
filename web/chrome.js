/* Windows 无边框窗口的自绘标题栏：最小化 / 最大化·还原 / 关闭到托盘，以及拖动区兜底。
   只有桌面外壳注入的 window.musicDock.win 为 true 时才启用；浏览器和其他平台不受影响。 */
(() => {
  const bridge = window.musicDock;
  if (!bridge || !bridge.win) return;

  document.documentElement.classList.add("win");

  const $ = (id) => document.getElementById(id);
  const controls = $("winControls");
  const maxBtn = $("winMax");
  if (controls) controls.hidden = false;

  const setMaximized = (on) => {
    if (!maxBtn) return;
    const use = maxBtn.querySelector("use");
    if (use) use.setAttribute("href", on ? "#i-win-restore" : "#i-win-max");
    const label = on ? "还原" : "最大化";
    maxBtn.title = label;
    maxBtn.setAttribute("aria-label", label);
    maxBtn.setAttribute("aria-pressed", on ? "true" : "false");
  };

  $("winMin")?.addEventListener("click", () => { bridge.winControl?.("min"); });
  /* 拖到屏幕顶端松开时 Windows 会自行最大化，图标状态由外壳的 mdWinState 事件回传同步。 */
  maxBtn?.addEventListener("click", () => { bridge.winControl?.("max"); });
  $("winClose")?.addEventListener("click", () => { bridge.winControl?.("close"); });

  window.addEventListener("mdWinState", (event) => setMaximized(Boolean(event.detail?.maximized)));

  /* 新版 WebView2 用 CSS app-region 原生拖动（带系统贴靠、双击最大化）；
     老版本不支持区域拖动时，在顶栏空白处按下交给外壳调用原生拖动。 */
  document.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || event.isTrusted === false) return;
    if (!event.target.closest?.(".topbar")) return;
    if (event.target.closest("a, button, input, .tabs, .top-right, .top-actions, .win-controls")) return;
    bridge.winDrag?.();
  });
})();
