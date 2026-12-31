/* MusicDock 前端：原生 JS，无构建步骤。所有用户数据都走 textContent，避免 XSS。 */

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const ACTIVE_STATES = new Set(["queued", "resolving", "downloading", "tagging"]);
const SUGGESTIONS = ["晴天 周杰伦", "五月天 温柔", "久石让 summer", "lofi"];
const SOURCE_WEIGHT = {
  netease: 9,
  kuwo: 8,
  qq: 7,
  kugou: 7,
  audius: 5,
  ccmixter: 5,
  wikimedia: 5,
  jamendo: 4,
  fma: 4,
  internetarchive: 3,
  "5sing": 2,
};
const LOW_PRIORITY_WORDS = ["伴奏", "翻唱", "原唱", "cover", "karaoke", "ktv", "纯音乐"];

const state = {
  view: "now",
  // 「在文件夹中显示」打开的是系统文件管理器，文案跟着平台走
  isWindows: /windows/i.test(navigator.userAgent || ""),
  isMac: /macintosh|mac os/i.test(navigator.userAgent || ""),
  sources: [],
  enabled: new Set(),
  results: new Map(),
  order: [],
  selected: new Set(),
  quality: "lossless",
  search: {
    active: false,
    done: false,
    keyword: "",
    total: 0,
    expected: 0,
    status: {},
  },
  queue: { active: [], recent: [] },
  library: [],
  remoteLibrary: [],
  remoteLibraryStats: { count: 0, size: 0 },
  remoteLoaded: false,
  localSongs: [],
  localImporting: false,
  playlists: [],
  activePlaylist: null,
  settings: null,
  playing: null,
  searchSource: null,
  libraryFilter: "",
  libraryTagFilter: "",
  libraryCollapsed: new Set(),
  librarySort: { key: "added", dir: "desc" },
  libraryGroup: "none",
  musictagAvailable: null,
  musicTagWatch: null,
  selected: new Set(),
  lastSelectedKey: null,
  rescanTarget: null,
  legacyRef: null,
  legacyBusy: false,
  refManagerOpen: false,
  animatedRows: new Set(),
  lyrics: { lines: [], active: -1, token: 0, offset: 0 },
};

let blankTemplate = null;

/* ---------- 小工具 ---------- */

function icon(name, cls = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  if (cls) svg.setAttribute("class", cls);
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "html") node.innerHTML = value;
    else if (key === "style") node.setAttribute("style", value);
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key.startsWith("on") && typeof value === "function") {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === "checked") node.checked = value;
    else if (value === true) node.setAttribute(key, "");
    else node.setAttribute(key, value);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function normalizeMatch(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s\-_·.,，。!！?？()（）\[\]【】'"]+/g, "");
}

function sortResults() {
  const target = normalizeMatch(state.search.keyword);
  const tokens = state.search.keyword
    .split(/\s+/)
    .map(normalizeMatch)
    .filter(Boolean);
  const score = (track) => {
    const title = normalizeMatch(track.title);
    const haystack = title + normalizeMatch(track.artist_text);
    const matched = tokens.filter((token) => haystack.includes(token)).length;
    const titleHits = tokens.filter((token) => title.includes(token)).length;
    const exact = title === target ? 1 : 0;
    const penalty = LOW_PRIORITY_WORDS.some((word) => title.includes(word)) ? 1 : 0;
    return (
      (SOURCE_WEIGHT[track.source] || 3) * 100 +
      exact * 25 -
      penalty * 18 +
      (tokens.length && matched === tokens.length ? 10 : 0) +
      titleHits * 4 +
      matched * 2 +
      (track.lossless ? 3 : 0)
    );
  };
  const scores = state.search.scores ??= new Map();
  for (const uid of state.order) {
    if (!scores.has(uid)) scores.set(uid, score(state.results.get(uid)));
  }
  state.order.sort((a, b) => scores.get(b) - scores.get(a));
}

function fmtDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

function fmtBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${value} B`;
}

function fmtSpeed(bytesPerSecond) {
  const value = Number(bytesPerSecond) || 0;
  if (value <= 0) return "";
  return `${(value / 1024 / 1024).toFixed(1)} MB/s`;
}

function sourceMeta(key) {
  if (key === "localfolder") return { key, name: "本地文件夹", short: "文件夹", accent: "#93baa4" };
  return state.sources.find((item) => item.key === key) || {
    key,
    name: key,
    short: key,
    accent: "#8d9187",
  };
}

function safeColor(value) {
  return /^#[0-9a-f]{3,8}$/i.test(value || "") ? value : "#8d9187";
}

function toast(title, message = "", kind = "info", timeout = 4200) {
  const container = $("#toasts");
  const node = el(
    "div",
    { class: `toast ${kind === "error" ? "is-error" : kind === "success" ? "is-success" : ""}` },
    el("div", {}, el("strong", { text: title }), message ? el("p", { text: message }) : null)
  );
  node.onclick = () => node.remove();
  container.prepend(node);
  while (container.children.length > 2) container.lastElementChild.remove();
  setTimeout(() => {
    node.style.opacity = "0";
    node.style.transform = "translateX(12px)";
    node.style.transition = "opacity 180ms ease, transform 180ms ease";
    setTimeout(() => node.remove(), 220);
  }, timeout);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (!response.ok) {
    const detail = typeof payload.detail === "string" ? payload.detail : `请求失败（${response.status}）`;
    throw new Error(detail);
  }
  return payload;
}

/* ---------- 本地歌曲：联网自动匹配歌词 ---------- */

const ONLINE_LYRICS_KEY = "musicdock.onlineLyrics.v1";
const ONLINE_LYRICS_TTL = 30 * 24 * 3600 * 1000;
const ONLINE_LYRICS_MISS_TTL = 10 * 60 * 1000;

function readOnlineLyricsCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(ONLINE_LYRICS_KEY) || "{}");
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

function writeOnlineLyricsCache(map) {
  try {
    const entries = Object.entries(map).sort((a, b) => (b[1]?.at || 0) - (a[1]?.at || 0)).slice(0, 200);
    localStorage.setItem(ONLINE_LYRICS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* 缓存写入失败不影响播放 */ }
}

function normalizeLyricLookup(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s\-_·.,，。!！?？()（）\[\]【】'"《》<>]/g, "");
}

function onlineLyricsCacheKey(track) {
  const artist = /^(未知艺术家|本地音乐|未知)$/.test(track.artist_text || "") ? "" : track.artist_text || "";
  return `${normalizeLyricLookup(track.title)}|${normalizeLyricLookup(artist)}`;
}

function lyricsSourceName(source) {
  if (!source) return "";
  try {
    return sourceMeta(source)?.name || source;
  } catch {
    return source;
  }
}

function lyricArtistMatches(target, candidate) {
  const clean = (value) => normalizeLyricLookup(String(value || "").split(/\s*[/、,&]\s*/)[0]);
  const a = clean(target);
  const b = clean(candidate);
  if (!a || !b) return true;
  return a === b || a.includes(b) || b.includes(a);
}

function lyricArtistExact(target, candidate) {
  const clean = (value) => normalizeLyricLookup(String(value || "").split(/\s*[/、,&]\s*/)[0]);
  const a = clean(target);
  const b = clean(candidate);
  return Boolean(a && b && (a === b || a.includes(b) || b.includes(a)));
}

async function apiWithTimeout(path, timeout = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await api(path, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function matchOnlineLyrics(track, { force = false } = {}) {
  if (!track) return null;
  const title = String(track.title || "").trim();
  if (!title) return null;
  const artist = /^(未知艺术家|本地音乐|未知)$/.test(track.artist_text || "") ? "" : String(track.artist_text || "").trim();
  const duration = Number(track.duration) || 0;
  const cacheKey = onlineLyricsCacheKey(track);
  const cache = readOnlineLyricsCache();
  if (!force) {
    const cached = cache[cacheKey];
    if (cached?.lrc && Date.now() - (cached.at || 0) < ONLINE_LYRICS_TTL) return { ...cached, fromCache: true };
    if (cached?.miss && Date.now() - (cached.at || 0) < ONLINE_LYRICS_MISS_TTL) return null;
  }
  const query = [title, artist].filter(Boolean).join(" ");
  const search = await apiWithTimeout(
    `api/search?q=${encodeURIComponent(query)}&sources=netease,kuwo,kugou&limit=8`,
    8000
  );
  const targetTitle = normalizeLyricLookup(title);
  const candidates = [];
  for (const key of ["netease", "kuwo", "kugou"]) {
    const tracks = search?.results?.[key]?.tracks;
    if (Array.isArray(tracks)) {
      for (const item of tracks) candidates.push({ ...item, source: item.source || key });
    }
  }
  const scored = [];
  for (const candidate of candidates) {
    if (normalizeLyricLookup(candidate.title) !== targetTitle) continue;
    const artistOk = !artist || !candidate.artist_text || lyricArtistMatches(artist, candidate.artist_text);
    if (!artistOk) continue;
    const exactArtist = lyricArtistExact(artist, candidate.artist_text);
    // 歌手完全一致时，本地文件被裁剪/拼接导致时长不同也允许匹配；否则用时长兜底排除错歌。
    if (!exactArtist && duration && candidate.duration && Math.abs(duration - Number(candidate.duration)) > 8) continue;
    let score = 0;
    if (exactArtist) score += 8;
    if (duration && candidate.duration) score += Math.max(0, 5 - Math.abs(duration - Number(candidate.duration)) / 2);
    if (candidate.source === "netease") score += 3;
    scored.push({ candidate, score });
  }
  scored.sort((a, b) => b.score - a.score);
  for (const { candidate } of scored.slice(0, 4)) {
    if (!candidate.uid) continue;
    try {
      const payload = await apiWithTimeout(`api/lyrics/${encodeURIComponent(candidate.uid)}`, 8000);
      const data = payload?.lyrics || payload || {};
      const lrc = String(data.lrc || "");
      if (!lrc.trim()) continue;
      const source = String(data.source || candidate.source || "");
      const entry = {
        lrc,
        translated: String(data.translated || ""),
        source,
        sourceName: lyricsSourceName(source) || "在线歌词",
        at: Date.now(),
      };
      cache[cacheKey] = entry;
      writeOnlineLyricsCache(cache);
      return entry;
    } catch { /* 换下一个候选 */ }
  }
  cache[cacheKey] = { miss: true, at: Date.now() };
  writeOnlineLyricsCache(cache);
  return null;
}

async function rememberLocalLyrics(track, matched) {
  if (!track || !matched) return;
  try {
    const next = await LocalFiles.updateLyrics(track.id, matched.lrc, matched.translated || "", matched.sourceName || matched.source || "");
    if (!next) return;
    for (const list of [state.localSongs, state.library, deck?.list]) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (entry && entry.kind === "localfile" && String(entry.id) === String(track.id)) {
          entry.lrc = next.lrc;
          entry.lrcTranslated = next.lrcTranslated || "";
          entry.lyricSource = next.lyricSource || "";
        }
      }
    }
  } catch { /* 写库失败不影响本次歌词显示 */ }
}

/* ---------- HiFiTi 站内搜索入口 ---------- */

function hifitiSearchUrl(keyword) {
  const base = "https://hifiti.com/search.php?mod=forum";
  return keyword ? `${base}&srchtxt=${encodeURIComponent(keyword)}&searchsubmit=yes` : "https://hifiti.com/";
}

async function openHifitiSearch() {
  const keyword = ($("#searchInput")?.value || "").trim();
  if (!keyword) {
    $("#searchInput")?.focus();
    toast("先输入关键词", "输入歌名或歌手后，再点「去 HiFiTi 搜」。", "info", 2400);
    return;
  }
  const url = hifitiSearchUrl(keyword);
  const bridge = window.musicDock;
  if (bridge && typeof bridge.openSearch === "function") {
    try {
      await bridge.openSearch("hifiti", keyword);
      return;
    } catch (error) {
      toast("无法打开内置浏览器", error?.message || "请检查网络后重试。", "error");
      return;
    }
  }
  let opened = null;
  try {
    opened = window.open(url, "_blank");
    if (opened) {
      try { opened.opener = null; } catch { /* 跨域后不可写，忽略 */ }
    }
  } catch { opened = null; }
  if (opened) {
    toast("已打开 HiFiTi 搜索", keyword, "success", 1800);
    return;
  }
  try {
    await navigator.clipboard?.writeText(url);
    toast("浏览器拦截了新窗口", "搜索链接已复制，粘贴到浏览器即可打开。", "info", 3600);
  } catch {
    toast("浏览器拦截了新窗口", "请允许弹出窗口后再点一次。", "error");
  }
}
window.openHifitiSearch = openHifitiSearch;

/* ---------- 启动 ---------- */

async function init() {
  blankTemplate = $("#blankState").cloneNode(true);
  loadLibraryViewPrefs();
  buildTagFilterMenu();
  const groupSelect = $("#libraryGroup");
  if (groupSelect) groupSelect.value = state.libraryGroup;
  syncLocalModeUI();
  bindDropVisuals();
  bindGlobalEvents();
  initLibrarySticky();
  initPlaylists();
  initDiscover();
  initContextMenus();
  document.addEventListener("click", event => {
    if (!event.target.closest(".source-board")) $(".source-board").open = false;
  });
  buildSuggestions();
  initAmbient();
  initPlayer();
  initFullscreen();
  initAccounts();
  await Promise.all([loadSources(), loadSettings(), loadLocalLibrary()]);
  refreshLegacyNotice();
  initMusicTagSupport();
  connectEvents();
  await restorePlayback();
  routeFromHash();
  refreshLibraryStats();
  const initialQuery = new URLSearchParams(location.search).get("q");
  if (initialQuery) {
    switchView("search");
    $("#searchInput").value = initialQuery;
    runSearch(initialQuery);
  }
}

function bindGlobalEvents() {
  $$("[data-view]").forEach((node) => {
    node.addEventListener("click", (event) => {
      event.preventDefault();
      switchView(node.dataset.view);
    });
  });
  // 播放条上的歌曲信息：按播放来源定位到歌单或曲库里的这一首。
  $("#trackLink")?.addEventListener("click", (event) => {
    event.preventDefault();
    if (typeof locateCurrentTrack === "function") locateCurrentTrack();
  });

  $("#searchForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const keyword = $("#searchInput").value.trim();
    if (!keyword) {
      $("#searchInput").focus();
      return;
    }
    runSearch(keyword);
  });

  $("#qualitySelect").addEventListener("change", (event) => {
    state.quality = event.target.value;
    localStorage.setItem("musicdock.quality", state.quality);
  });

  $("#sourceFilter").addEventListener("click", (event) => {
    const chip = event.target.closest("[data-source]");
    if (!chip) return;
    toggleSource(chip.dataset.source);
  });

  $("#results").addEventListener("click", (event) => {
    const suggestion = event.target.closest("[data-q]");
    if (suggestion) {
      $("#searchInput").value = suggestion.dataset.q;
      runSearch(suggestion.dataset.q);
      return;
    }
    const action = event.target.closest("[data-act]");
    if (action) {
      const row = action.closest("[data-uid]");
      const track = state.results.get(row?.dataset.uid);
      if (!track) return;
      if (action.dataset.act === "preview") playTrack(track);
      if (action.dataset.act === "download") enqueueTracks([track]);
    }
  });

  $("#results").addEventListener("change", (event) => {
    if (event.target.id === "selectAll") {
      const checked = event.target.checked;
      for (const track of visibleResults()) {
        if (checked) state.selected.add(track.uid);
        else state.selected.delete(track.uid);
      }
      renderResults();
      updateSelectionBar();
      return;
    }
    if (event.target.classList.contains("row-check")) {
      const row = event.target.closest("[data-uid]");
      if (!row) return;
      if (event.target.checked) state.selected.add(row.dataset.uid);
      else state.selected.delete(row.dataset.uid);
      row.classList.toggle("is-selected", event.target.checked);
      updateSelectionBar();
    }
  });

  $("#clearSelection").addEventListener("click", () => {
    state.selected.clear();
    renderResults();
    updateSelectionBar();
  });

  $("#downloadSelected").addEventListener("click", () => {
    const tracks = [...state.selected].map((uid) => state.results.get(uid)).filter(Boolean);
    if (!tracks.length) return;
    enqueueTracks(tracks);
    state.selected.clear();
    renderResults();
    updateSelectionBar();
  });

  $("#queueBtn").addEventListener("click", openQueue);
  $("#closeQueue").addEventListener("click", closeQueue);
  $("#overlay").addEventListener("click", closeQueue);
  $("#queueFolderBtn").addEventListener("click", openMusicFolder);
  $("#folderBtn").addEventListener("click", openMusicFolder);
  $("#libraryFolderBtn").addEventListener("click", openMusicFolder);
  $("#openFolderBtn").addEventListener("click", openMusicFolder);

  $("#importFolderBtn").addEventListener("click", triggerImportFolder);
  $("#legacyMigrateBtn")?.addEventListener("click", legacyMigrate);
  $("#legacyDropBtn")?.addEventListener("click", legacyDropAll);
  $("#folderInput").addEventListener("change", (event) => {
    const files = [...event.target.files];
    event.target.value = "";
    const rescanFolder = state.rescanTarget || "";
    state.rescanTarget = null;
    if (files.length) importFolderFiles(files, { rescanFolder });
  });
  $("#localManageBtn").addEventListener("click", openLocalManager);

  $("#libraryFilter").addEventListener("input", (event) => {
    state.libraryFilter = event.target.value.trim();
    pruneLibrarySelection(visibleLibraryItems());
    renderLibrary();
  });
  $("#libraryGroup").addEventListener("change", (event) => {
    state.libraryGroup = ["none", "folder", "artist"].includes(event.target.value) ? event.target.value : "none";
    saveLibraryViewPrefs();
    pruneLibrarySelection(visibleLibraryItems());
    renderLibrary();
  });
  const tagFilterBtn = $("#libraryTagFilterBtn");
  const tagFilterMenu = $("#libraryTagFilterMenu");
  tagFilterBtn?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (tagFilterMenu?.hidden) openTagFilterMenu();
    else closeTagFilterMenu();
  });
  tagFilterBtn?.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    openTagFilterMenu();
  });
  tagFilterMenu?.addEventListener("keydown", (event) => {
    const options = [...tagFilterMenu.querySelectorAll(".lib-filter-option")];
    const index = options.indexOf(document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      options[(index + 1) % options.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      options[(index - 1 + options.length) % options.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      options[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      options[options.length - 1]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeTagFilterMenu({ focus: true });
    } else if (event.key === "Tab") {
      closeTagFilterMenu();
    }
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest?.("#libraryTagFilterWrap")) closeTagFilterMenu();
  });
  $("#libPickBadBtn")?.addEventListener("click", pickBadTagItems);
  $("#libFoldAllBtn")?.addEventListener("click", toggleAllLibraryGroups);
  $("#mtReloadNowBtn")?.addEventListener("click", () => { pollMusicTagWatch(); });
  $("#mtStopWatchBtn")?.addEventListener("click", () => {
    stopMusicTagWatch();
    toast("已停止监听 MusicTag", "标签不会再自动读回；可以随时选中歌曲点「读回标签」。", "info", 3600);
  });
  $("#libBatchbar").addEventListener("click", handleBatchAction);
  $("#hifitiBtn").addEventListener("click", openHifitiSearch);

  $("#settingsForm").addEventListener("submit", saveSettings);
  $("#libraryList").addEventListener("click", handleLibraryAction);
  $("#libraryList").addEventListener("keydown", (event) => {
    const groupRow = event.target.closest?.(".lib-group-row");
    if (groupRow) {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        toggleLibraryGroup(groupRow.dataset.group || "");
      }
      return;
    }
    const row = event.target.closest?.(".lib-row");
    if (!row) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const rows = $$("#libraryList .lib-row");
      const index = rows.indexOf(row);
      const next = rows[index + (event.key === "ArrowDown" ? 1 : -1)];
      if (next) {
        event.preventDefault();
        next.focus();
      }
      return;
    }
    if (event.key !== "Enter" && event.key !== " ") return;
    if (event.target.closest(".lib-check") || event.target.closest("button")) return;
    event.preventDefault();
    const item = state.library.find((entry) => String(entry.id) === row.dataset.id);
    if (item) playLibraryItem(item);
  });

  $("#playlistBtn").addEventListener("click", openPlaylistModal);
  $("#modalClose").addEventListener("click", closeModal);
  $("#modalLayer").addEventListener("click", (event) => {
    if (event.target.id === "modalLayer") closeModal();
  });

  $("#playerToggle").addEventListener("click", togglePlayback);
  $("#playerClose").addEventListener("click", closePlayer);
  $("#playerLyrics").addEventListener("click", toggleLyrics);
  initLyricsDrag();
  const audio = $("#audio");
  audio.addEventListener("play", () => {
    $("#playerToggle").replaceChildren(icon("pause"));
    $("#playerToggle").setAttribute("aria-label", "暂停");
    document.body.classList.add("is-playing");
    if (typeof pushDesktopLyrics === "function") pushDesktopLyrics();
  });
  audio.addEventListener("pause", () => {
    $("#playerToggle").replaceChildren(icon("play"));
    $("#playerToggle").setAttribute("aria-label", "播放");
    document.body.classList.remove("is-playing");
    if (typeof pushDesktopLyrics === "function") pushDesktopLyrics();
  });
  document.addEventListener("keydown", (event) => {
    const tag = document.activeElement?.tagName;
    const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
    if (event.key === "F11") {
      event.preventDefault();
      if (typeof toggleFullscreenMode === "function") toggleFullscreenMode();
      return;
    }
    // F 键：输入框外切换全屏沉浸模式（带修饰键时留给系统快捷键）。
    if ((event.key === "f" || event.key === "F") && !typing && !event.ctrlKey && !event.metaKey && !event.altKey && $("#modalLayer").hidden) {
      if (typeof toggleFullscreenMode === "function") {
        event.preventDefault();
        toggleFullscreenMode();
      }
      return;
    }
    if (event.key === "/" && !typing) {
      event.preventDefault();
      switchView("search");
      $("#searchInput").focus();
    }
    if (event.key === "Escape") {
      if (typeof closeCtxMenu === "function") closeCtxMenu();
      if (!$("#modalLayer").hidden) closeModal();
      else if ($("#queueDrawer").classList.contains("is-open")) closeQueue();
      else if (typeof isFullscreenMode === "function" && isFullscreenMode()) exitFullscreenMode();
      else if (state.view === "now") switchView("search");
    }
    if (event.code === "Space" && !typing && tag !== "BUTTON" && state.playing && $("#modalLayer").hidden) {
      event.preventDefault();
      togglePlayback();
    }
  });

  window.addEventListener("hashchange", routeFromHash);
}

function buildSuggestions() {
  const container = $("#suggestions");
  container.replaceChildren();
  for (const keyword of SUGGESTIONS) {
    container.append(el("button", { type: "button", dataset: { q: keyword }, text: keyword }));
  }
}

/* ---------- 数据加载 ---------- */

async function loadSources() {
  try {
    const payload = await api("api/sources");
    state.sources = payload.sources;
    let saved = null;
    try {
      saved = JSON.parse(localStorage.getItem("musicdock.sources") || "null");
    } catch {
      saved = null;
    }
    const valid = new Set(state.sources.map((source) => source.key));
    const initial = Array.isArray(saved) ? saved.filter((key) => valid.has(key)) : null;
    // 新版本新增的音源（浏览器里从没见过）自动并入默认选择，用户自己关掉的保持关闭
    let known = null;
    try {
      known = JSON.parse(localStorage.getItem("musicdock.sources.known") || "null");
    } catch {
      known = null;
    }
    let merged = initial;
    if (initial && initial.length) {
      const seen = new Set(Array.isArray(known) ? known : initial);
      for (const source of state.sources) {
        if (!seen.has(source.key) && source.default_enabled && !merged.includes(source.key)) {
          merged = [...merged, source.key];
        }
      }
    }
    state.enabled = new Set(
      merged && merged.length ? merged : state.sources.filter((source) => source.default_enabled).map((source) => source.key)
    );
    localStorage.setItem("musicdock.sources.known", JSON.stringify(state.sources.map((source) => source.key)));
    if (merged && merged.length) localStorage.setItem("musicdock.sources", JSON.stringify(merged));
    if (!state.enabled.size) state.enabled.add(state.sources[0].key);
    renderSourceFilter();
    renderSourceBoard();
    renderSourceNotes();
  } catch (error) {
    toast("音源列表加载失败", error.message, "error");
  }
}

async function loadSettings() {
  try {
    const settings = await api("api/settings");
    state.settings = settings;
    $("#saveDir").value = settings.save_dir;
    $("#concurrency").value = String(settings.concurrency);
    $("#mirrorToggle").checked = settings.mirror_enabled;
    const quality = localStorage.getItem("musicdock.quality");
    state.quality = quality || settings.quality_pref || "lossless";
    $("#qualitySelect").value = state.quality;
    $("#defaultQuality").value = settings.quality_pref || "lossless";
    $("#versionText").textContent = `v${settings.version}`;
  } catch (error) {
    toast("设置加载失败", error.message, "error");
  }
}

async function refreshLibraryStats() {
  try {
    const payload = await api("api/library?limit=1");
    const stats = payload.stats || { count: 0, size: 0 };
    state.remoteLibraryStats = stats;
  } catch {
    /* 统计失败不打扰 */
  }
  updateLibrarySummary();
}

function remoteCountOf() {
  const remoteStats = state.remoteLibraryStats || { count: 0, size: 0 };
  return state.remoteLoaded ? Math.max(Number(remoteStats.count) || 0, state.remoteLibrary.length) : Number(remoteStats.count) || 0;
}

function localRootCount() {
  if (LocalFiles.isReference()) {
    const roots = LocalFiles.roots();
    if (roots.length) return roots.length;
    return new Set(state.localSongs.map((item) => item.root || item.folder || "")).size;
  }
  return new Set(state.localSongs.map((item) => item.folder || "")).size;
}

function librarySummaryText() {
  const ref = LocalFiles.isReference();
  const localCount = state.localSongs.length;
  const localSize = state.localSongs.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
  const remoteStats = state.remoteLibraryStats || { count: 0, size: 0 };
  const remoteCount = remoteCountOf();
  const remoteSize = Number(remoteStats.size) || 0;
  const count = remoteCount + localCount;
  if (!count) {
    return ref
      ? "还没有歌曲。搜索下载，或添加本地音乐文件夹（只建立索引引用，不复制音频文件）。"
      : "还没有歌曲。搜索下载，或导入本地文件夹。";
  }
  if (ref) {
    const parts = [`${count} 首`];
    if (remoteCount) parts.push(`下载 ${remoteCount} 首 · ${fmtBytes(remoteSize)}`);
    if (localCount) parts.push(`本地引用 ${localCount} 首 · ${fmtBytes(localSize)}（来自 ${localRootCount()} 个文件夹，仅索引）`);
    return parts.join(" · ");
  }
  const parts = [`${count} 首`, fmtBytes(remoteSize + localSize)];
  if (localCount) parts.push(`本地副本 ${localCount} 首`);
  if (state.settings?.save_dir) parts.push(state.settings.save_dir);
  return parts.join(" · ");
}

function updateLibrarySummary() {
  const node = $("#libraryStats");
  if (node) node.textContent = librarySummaryText();
  const manage = $("#localManageBtn");
  if (manage) {
    const roots = LocalFiles.isReference() ? LocalFiles.roots().length : 0;
    manage.hidden = state.localSongs.length === 0 && roots === 0;
  }
  const folderBtn = $("#libraryFolderBtn");
  if (folderBtn && LocalFiles.isReference()) folderBtn.hidden = remoteCountOf() === 0;
  updateLibraryToolbar();
}

/* ---------- 音源状态 ---------- */

function renderSourceFilter() {
  const container = $("#sourceFilter");
  container.replaceChildren();
  for (const source of state.sources) {
    const on = state.enabled.has(source.key);
    const chip = el(
      "button",
      {
        type: "button",
        class: `chip ${on ? "is-on" : "is-off"}`,
        dataset: { source: source.key },
        title: source.note,
        "aria-pressed": on ? "true" : "false",
      },
      el("span", { class: "dot", style: `--c:${safeColor(source.accent)}` }),
      source.short
    );
    container.append(chip);
  }
}

function renderSourceBoard() {
  const board = $("#sourceBoard");
  board.replaceChildren();
  for (const source of state.sources) {
    const status = state.search.status[source.key] || {};
    let uiState = "idle";
    let label = "待命";
    if (!state.enabled.has(source.key)) {
      uiState = "off";
      label = "关闭";
    } else if (state.search.active && !status.done) {
      uiState = status.error ? "error" : "busy";
      label = status.error ? "失败" : "搜索中";
    } else if (status.done) {
      uiState = status.error ? "error" : "ok";
      label = status.error ? "失败" : `${status.count ?? 0} 首`;
    }
    board.append(
      el(
        "li",
        { dataset: { state: uiState }, title: status.error || source.note || "" },
        el("span", { class: "dot" }),
        el("span", { class: "b-name", text: source.name }),
        el("span", { class: "b-state", text: label })
      )
    );
  }
  const enabled = state.sources.filter((source) => state.enabled.has(source.key));
  if (state.search.active) {
    const done = enabled.filter((source) => state.search.status[source.key]?.done).length;
    $("#sourceSummary").textContent = `${done}/${enabled.length} 已返回`;
  } else if (state.search.done) {
    $("#sourceSummary").textContent = `${state.search.total} 首`;
  } else {
    $("#sourceSummary").textContent = `${enabled.length} / ${state.sources.length} 启用`;
  }
}

function renderSourceNotes() {
  const list = $("#sourceNotes");
  list.replaceChildren();
  for (const source of state.sources) {
    list.append(
      el(
        "li",
        {},
        el("span", { class: "dot", style: `--c:${safeColor(source.accent)}` }),
        el("span", { class: "name", text: source.name }),
        el("span", { text: source.note || (source.supports_lossless ? "支持无损" : "公开音源") })
      )
    );
  }
}

function toggleSource(key) {
  if (state.enabled.has(key)) {
    if (state.enabled.size === 1) {
      toast("至少保留一个音源", "全部关掉就搜不了歌了。", "error");
      return;
    }
    state.enabled.delete(key);
  } else {
    state.enabled.add(key);
  }
  localStorage.setItem("musicdock.sources", JSON.stringify([...state.enabled]));
  renderSourceFilter();
  renderSourceBoard();
}

/* ---------- 搜索 ---------- */

function visibleResults() {
  return state.order.map((uid) => state.results.get(uid)).filter(Boolean);
}

function runSearch(keyword) {
  state.searchSource?.close();
  document.body.classList.add("has-search");
  const url = new URL(location.href);
  url.searchParams.set("q", keyword);
  history.replaceState(null, "", url);
  state.search = {
    active: true,
    done: false,
    keyword,
    total: 0,
    expected: state.enabled.size,
    status: {},
  };
  resultsWindow.clear();
  state.results.clear();
  state.order = [];
  state.selected.clear();
  state.animatedRows.clear();
  updateSelectionBar();
  document.body.classList.add("is-searching");
  $(".source-board").open = false;
  $("#searchBtn").disabled = true;
  $("#searchBtn").textContent = "搜索中";
  renderSourceBoard();
  renderResults();
  updateSearchMeta();

  const keys = [...state.enabled].join(",");
  const source = new EventSource(
    `api/search/stream?q=${encodeURIComponent(keyword)}&sources=${encodeURIComponent(keys)}&limit=12`
  );
  state.searchSource = source;
  let received = false;

  source.onmessage = (event) => {
    if (source !== state.searchSource) return;
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload.type === "start") {
      for (const item of payload.sources) {
        state.search.status[item.key] = { done: false, count: 0, error: null };
      }
      renderSourceBoard();
      return;
    }
    if (payload.type === "result") {
      received = true;
      state.search.status[payload.source] = {
        done: true,
        count: payload.count,
        error: payload.error,
        ms: payload.ms,
      };
      if (payload.tracks?.length) {
        for (const track of payload.tracks) {
          if (!state.results.has(track.uid)) {
            state.results.set(track.uid, track);
            state.order.push(track.uid);
          }
        }
      }
      state.search.total = state.order.length;
      sortResults();
      renderSourceBoard();
      renderResults();
      updateSearchMeta();
      return;
    }
    if (payload.type === "done") {
      finishSearch();
      return;
    }
    if (payload.type === "error") {
      finishSearch(payload.message);
    }
  };

  source.onerror = () => {
    if (!state.search.active || source !== state.searchSource) return;
    source.close();
    if (!received) fallbackSearch(keyword);
    else finishSearch("连接中断，已收到部分结果");
  };
}

async function fallbackSearch(keyword) {
  const owner = state.search;
  try {
    const keys = [...state.enabled].join(",");
    const payload = await api(
      `api/search?q=${encodeURIComponent(keyword)}&sources=${encodeURIComponent(keys)}&limit=12`
    );
    if (owner !== state.search) return;
    for (const [key, result] of Object.entries(payload.results)) {
      state.search.status[key] = { done: true, count: result.count, error: result.error, ms: result.ms };
      for (const track of result.tracks) {
        if (!state.results.has(track.uid)) {
          state.results.set(track.uid, track);
          state.order.push(track.uid);
        }
      }
    }
    state.search.total = state.order.length;
    sortResults();
    finishSearch();
  } catch (error) {
    if (owner === state.search) finishSearch(error.message);
  }
}

function finishSearch(message = "") {
  state.search.active = false;
  state.search.done = true;
  state.searchSource?.close();
  state.searchSource = null;
  document.body.classList.remove("is-searching");
  $("#searchBtn").disabled = false;
  $("#searchBtn").textContent = "搜索";
  renderSourceBoard();
  renderResults();
  updateSearchMeta(message);
  if (!state.order.length) {
    toast("没有找到结果", "换个关键词，或者少开几个音源再试。", "error");
  }
}

function updateSearchMeta(message = "") {
  const meta = $("#searchMeta");
  meta.replaceChildren();
  const enabledCount = state.enabled.size;
  if (state.search.active) {
    meta.append(el("span", { class: "spinner" }));
    const done = Object.values(state.search.status).filter((item) => item.done).length;
    meta.append(
      el("span", { class: "meta-strong", text: `正在搜索「${state.search.keyword}」` }),
      el("span", { text: `已收到 ${state.search.total} 首 · ${done}/${enabledCount} 个音源返回` })
    );
    return;
  }
  if (state.search.done) {
    const failed = Object.entries(state.search.status).filter(([, value]) => value.error);
    meta.append(
      el("span", { class: "meta-strong", text: `「${state.search.keyword}」` }),
      el("span", { text: `${state.search.total} 首` })
    );
    if (failed.length) {
      meta.append(
        el("span", {
          text: `${failed.length} 个音源失败`,
          title: failed.map(([key, value]) => `${sourceMeta(key).name}: ${value.error}`).join("\n"),
        })
      );
    }
    if (message) meta.append(el("span", { text: message }));
  }
}

/* ---------- 结果渲染 ---------- */

const resultsWindow = new SongRows("#results", 69, trackRow, (row, track) => {
  const checked = state.selected.has(track.uid);
  row.classList.toggle("is-selected", checked);
  row.classList.toggle("is-playing", state.playing?.uid === track.uid);
  const box = row.querySelector(".row-check");
  if (box.checked !== checked) box.checked = checked;
});

function syncSelectAll() {
  const box = $("#selectAll");
  if (box) {
    box.checked = state.order.length > 0 && state.selected.size === state.order.length;
    box.indeterminate = state.selected.size > 0 && !box.checked;
  }
}

function renderResults() {
  const container = $("#results");
  if (state.view !== "search") {
    if (container.childElementCount) resultsWindow.clear();
    return;
  }
  if (!state.order.length) resultsWindow.clear();
  container.classList.toggle(
    "is-empty",
    !state.order.length && !state.search.active && !state.search.done
  );

  if (state.search.active && !state.order.length) {
    for (let i = 0; i < 5; i += 1) container.append(skeletonRow(i));
    return;
  }

  if (!state.order.length) {
    if (state.search.done) {
      container.append(emptyResults());
    } else {
      container.append(blankTemplate.cloneNode(true));
    }
    return;
  }

  resultsWindow.show(visibleResults(), resultHead);
  syncSelectAll();
}

function resultHead() {
  const allSelected = visibleResults().every((track) => state.selected.has(track.uid));
  return el(
    "div",
    { class: "result-head" },
    el(
      "label",
      { class: "check" },
      el("input", {
        type: "checkbox",
        id: "selectAll",
        checked: allSelected,
        "aria-label": "全选当前结果",
      })
    ),
    el("span", { text: "歌曲" }),
    el("span", { text: "专辑" }),
    el("span", { text: "时长" }),
    el("span", { text: "音质" }),
    el("span", { text: "音源" }),
    el("span", { text: "操作", style: "text-align:right" })
  );
}

function trackRow(track, index = 0) {
  const meta = sourceMeta(track.source);
  const selected = state.selected.has(track.uid);
  const playing = state.playing?.uid === track.uid;
  const isNew = !state.animatedRows.has(track.uid);
  if (isNew) state.animatedRows.add(track.uid);
  const row = el("div", {
    class: `track-row${selected ? " is-selected" : ""}${playing ? " is-playing" : ""}${isNew ? " row-enter" : ""}`,
    dataset: { uid: track.uid },
    style: `--i:${Math.min(index, 12)}`,
  });

  row.append(
    el(
      "label",
      { class: "check" },
      el("input", {
        type: "checkbox",
        class: "row-check",
        checked: selected,
        "aria-label": `选择 ${track.title}`,
      })
    ),
    el(
      "div",
      { class: "track-main" },
      coverNode(track, "cover"),
      el(
        "div",
        { class: "track-text" },
        el("span", { class: "t-title", text: track.title, title: track.title }),
        el("span", { class: "t-artist", text: track.artist_text, title: track.artist_text })
      )
    ),
    el("div", { class: "t-album", text: track.album || "—", title: track.album || "" }),
    el("div", { class: "t-duration", text: track.duration ? fmtDuration(track.duration) : "—" }),
    el(
      "div",
      { class: "col-quality" },
      el("span", {
        class: `badge q-${track.max_quality}`,
        text: track.max_quality === "flac" ? "无损" : track.max_quality_label,
      })
    ),
    el(
      "div",
      { class: "col-source" },
      el(
        "span",
        { class: "source-pill" },
        el("span", { class: "dot", style: `--c:${safeColor(meta.accent)}` }),
        meta.short
      )
    ),
    el(
      "div",
      { class: "row-actions" },
      el(
        "button",
        {
          type: "button",
          class: "row-btn",
          dataset: { act: "preview" },
          title: "试听",
          "aria-label": `试听 ${track.title}`,
        },
        icon("play")
      ),
      el(
        "button",
        {
          type: "button",
          class: "row-btn is-accent",
          dataset: { act: "download" },
          title: "下载",
          "aria-label": `下载 ${track.title}`,
        },
        icon("download")
      )
    )
  );
  return row;
}

function skeletonRow(index) {
  return el(
    "div",
    { class: "skeleton-row" },
    el("span"),
    el(
      "div",
      { class: "track-main" },
      el("span", { class: "sk sk-cover" }),
      el("div", { style: "flex:1" }, el("div", { class: "sk sk-title" }), el("div", { class: "sk sk-sub" }))
    ),
    el("span", { class: "sk sk-album" }),
    el("span", { class: "sk sk-duration" }),
    el("span", { class: "sk sk-quality" }),
    el("span", { class: "sk sk-source" }),
    el("span")
  );
}

function emptyResults() {
  return el(
    "div",
    { class: "blank-state" },
    el(
      "div",
      { class: "blank-art", "aria-hidden": "true" },
      ...[28, 54, 42, 72, 46, 62, 34, 58, 40, 68, 44, 60].map((height) =>
        el("span", { style: `--h:${height}%` })
      )
    ),
    el("h2", { text: "没有找到" }),
    el("p", { text: "换个关键词试试，或者打开更多音源。" }),
    el(
      "div",
      { class: "suggestions" },
      ...SUGGESTIONS.slice(0, 3).map((keyword) =>
        el("button", { type: "button", dataset: { q: keyword }, text: keyword })
      )
    )
  );
}

function coverNode(track, className) {
  if (track.cover_url && /^(https?:|data:|blob:|(?:\.?\/)?api\/)/i.test(track.cover_url)) {
    const image = el("img", {
      class: className,
      src: track.cover_url,
      alt: "",
      loading: "lazy",
      referrerpolicy: "no-referrer",
    });
    image.addEventListener("error", () => {
      image.replaceWith(fallbackCover(className));
    }, { once: true });
    return image;
  }
  return fallbackCover(className);
}

function fallbackCover(className) {
  return el("div", { class: `${className} cover-fallback` }, icon("music"));
}

function updateSelectionBar() {
  syncSelectAll();
  const bar = $("#selectionBar");
  const count = state.selected.size;
  bar.hidden = count === 0;
  $("#selectionCount").textContent = String(count);
}

/* ---------- 下载 ---------- */

async function enqueueTracks(tracks) {
  if (!tracks.length) return;
  try {
    const payload = await api("api/downloads", {
      method: "POST",
      body: JSON.stringify({
        items: tracks.map((track) => ({ uid: track.uid })),
        quality: state.quality,
      }),
    });
    toast(
      `已加入队列`,
      `${payload.count} 首 · ${state.quality === "lossless" ? "无损优先" : state.quality === "standard" ? "标准音质" : "最高音质"}`,
      "success"
    );
    openQueue();
  } catch (error) {
    toast("加入队列失败", error.message, "error");
  }
}

function connectEvents() {
  const events = new EventSource("api/events");
  events.onmessage = (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch {
      return;
    }
    if (payload.type === "snapshot") {
      state.queue = payload.data;
      renderQueue();
      return;
    }
    if (payload.type === "job") {
      applyJob(payload.job);
      return;
    }
    // 文件入库后再更新曲库，每首只请求一次。
    if (payload.type === "library") {
      if (state.view === "library") loadLibrary();
      else refreshLibraryStats();
    }
  };
}

function applyJob(job) {
  // 进度推送只触碰该任务的文字和进度条，避免一批下载时反复生成整张列表。
  const index = state.queue.active.findIndex(item => item.id === job.id);
  if (index >= 0 && ACTIVE_STATES.has(job.status)) {
    state.queue.active[index] = job;
    const row = $("#queueActive").children[index];
    if (row && row.dataset.job === job.id) updateJobRow(row, job, true);
    return;
  }
  const wasDone = state.queue.recent.some((item) => item.id === job.id && item.status === job.status);
  state.queue.active = state.queue.active.filter((item) => item.id !== job.id);
  state.queue.recent = state.queue.recent.filter((item) => item.id !== job.id);
  if (ACTIVE_STATES.has(job.status)) {
    state.queue.active.unshift(job);
    if (state.queue.active.length > 1 && $("#queueDrawer").classList.contains("is-open")) {
      $("#queueActive").prepend(queueItem(job, true));
      updateQueueCount();
      return;
    }
  } else {
    state.queue.recent.unshift(job);
    state.queue.recent = state.queue.recent.slice(0, 30);
    if (!wasDone && job.status === "done") {
      toast("下载完成", `${job.track.title} · ${job.quality_label}`, "success", 2600);
    }
    if (!wasDone && job.status === "failed") {
      toast("下载失败", `${job.track.title}：${job.error}`, "error", 6200);
    }
  }
  renderQueue();
}

function updateQueueCount() {
  const activeCount = state.queue.active.length;
  $("#queueCount").hidden = activeCount === 0;
  $("#queueCount").textContent = String(activeCount);
  $("#queueSummary").textContent = activeCount
    ? `${activeCount} 个任务进行中`
    : state.queue.recent.length
      ? "队列空闲"
      : "还没有任务";

}

function renderQueue() {
  updateQueueCount();
  const activeContainer = $("#queueActive");
  const recentContainer = $("#queueRecent");
  activeContainer.replaceChildren();
  recentContainer.replaceChildren();
  if (!$("#queueDrawer").classList.contains("is-open")) return;
  if (!state.queue.active.length) {
    activeContainer.append(el("p", { class: "queue-empty", text: "队列空闲。搜索后点下载即可。" }));
  } else {
    const fragment = document.createDocumentFragment();
    for (const job of state.queue.active) fragment.append(queueItem(job, true));
    activeContainer.append(fragment);
  }

  if (!state.queue.recent.length) {
    recentContainer.append(el("p", { class: "queue-empty", text: "还没有完成的任务。" }));
  } else {
    for (const job of state.queue.recent.slice(0, 8)) recentContainer.append(queueItem(job, false));
  }
}

function updateJobRow(row, job, active) {
  const percent = Math.max(0, Math.min(100, Number(job.percent) || 0));
  const subtitle = active
    ? job.status === "downloading"
      ? `${fmtBytes(job.bytes_done)} / ${fmtBytes(job.bytes_total)} · ${fmtSpeed(job.speed) || "连接中"}`
      : job.status_text
    : job.status === "done"
      ? `${job.quality_label || ""} · ${fmtBytes(job.bytes_done)}`
      : job.error || job.status_text;

  row.querySelector(".q-sub").textContent = `${job.track.artist_text} · ${subtitle}`;
  if (active) {
    row.querySelector(".q-progress span").style.width = percent + "%";
    row.querySelector(".q-meta span:first-child").textContent = job.status === "downloading" ? percent.toFixed(1) + "%" : job.status_text;
    row.querySelector(".q-meta span:last-child").textContent = job.note || job.quality_label || "";
  }
}

function queueItem(job, active) {
  const item = el(
    "div",
    { class: "queue-item", dataset:{job:job.id} },
    coverNode(job.track, "cover"),
    el(
      "div",
      { style: "min-width:0" },
      el("div", { class: "q-title", text: job.track.title, title: job.track.title }),
      el("div", { class: "q-sub" }),
      active
        ? el("div", {},
            el("div", { class: "q-progress" }, el("span")),
            el("div", { class: "q-meta" }, el("span"), el("span"))
          )
        : null
    ),
    active
      ? el(
          "button",
          {
            type: "button",
            class: "icon-btn q-cancel",
            title: "取消",
            "aria-label": "取消下载",
            onclick: () => cancelJob(job.id),
          },
          icon("close")
        )
      : el("span", { title: job.path || "", style: "align-self:center;color:var(--faint);font-size:10px;text-align:right" }, job.status === "done" ? "完成" : "失败")
  );
  updateJobRow(item, job, active);
  return item;
}

async function cancelJob(jobId) {
  try {
    await api(`api/downloads/${jobId}`, { method: "DELETE" });
  } catch (error) {
    toast("取消失败", error.message, "error");
  }
}

function openQueue() {
  $("#queueDrawer").classList.add("is-open");
  $("#queueDrawer").setAttribute("aria-hidden", "false");
  $("#overlay").hidden = false;
  document.body.classList.add("drawer-open");
  renderQueue();
}

function closeQueue() {
  $("#queueDrawer").classList.remove("is-open");
  $("#queueDrawer").setAttribute("aria-hidden", "true");
  $("#overlay").hidden = true;
  document.body.classList.remove("drawer-open");
  renderQueue();
}

async function openMusicFolder() {
  try {
    await api("api/open-folder", { method: "POST", body: "{}" });
  } catch (error) {
    toast("无法打开目录", error.message, "error");
  }
}

/* ---------- 曲库 ---------- */

const libraryWindow = new SongRows("#libraryList", 69, libraryRow);
let indexedSongs = null, searchTexts = [];
let libraryRequest = 0;

/* ---------- 曲库排序、分组与多选 ---------- */

const LIBRARY_SORT_KEY = "musicdock.library.sort.v1";
const LIBRARY_GROUP_KEY = "musicdock.library.group.v1";
const LIBRARY_COLLAPSED_KEY = "musicdock.library.collapsed.v1";
const LIBRARY_SORT_KEYS = ["added", "title", "quality", "source", "size"];
const libCollator = typeof Intl !== "undefined" && Intl.Collator
  ? new Intl.Collator("zh-Hans-CN", { numeric: true, sensitivity: "base" })
  : null;

function libCompareText(a, b) {
  return libCollator ? libCollator.compare(a || "", b || "") : String(a || "").localeCompare(String(b || ""), "zh");
}

function loadLibraryViewPrefs() {
  try {
    const sort = JSON.parse(localStorage.getItem(LIBRARY_SORT_KEY) || "null");
    if (sort && LIBRARY_SORT_KEYS.includes(sort.key)) {
      state.librarySort = { key: sort.key, dir: sort.dir === "asc" ? "asc" : "desc" };
    }
  } catch { /* 损坏的偏好按默认排序 */ }
  try {
    const group = localStorage.getItem(LIBRARY_GROUP_KEY);
    if (["none", "folder", "artist"].includes(group)) state.libraryGroup = group;
  } catch { /* 忽略 */ }
  state.libraryCollapsed = readLibraryCollapsed();
}

function readLibraryCollapsed() {
  const out = new Set();
  try {
    const saved = JSON.parse(localStorage.getItem(LIBRARY_COLLAPSED_KEY) || "null");
    if (saved && typeof saved === "object") {
      for (const kind of ["folder", "artist"]) {
        const list = Array.isArray(saved[kind]) ? saved[kind] : [];
        for (const name of list) if (typeof name === "string" && name) out.add(`${kind}:${name}`);
      }
    }
  } catch { /* 损坏的折叠状态按全部展开处理 */ }
  return out;
}

function saveLibraryCollapsed() {
  try {
    const data = { folder: [], artist: [] };
    for (const key of state.libraryCollapsed) {
      const idx = key.indexOf(":");
      if (idx <= 0) continue;
      const kind = key.slice(0, idx);
      const name = key.slice(idx + 1);
      if ((kind === "folder" || kind === "artist") && name) data[kind].push(name);
    }
    localStorage.setItem(LIBRARY_COLLAPSED_KEY, JSON.stringify(data));
  } catch { /* 忽略 */ }
}

function libraryCollapseKey(group) {
  return `${state.libraryGroup}:${group || ""}`;
}

function isLibraryCollapsed(group) {
  return state.libraryGroup !== "none" && state.libraryCollapsed.has(libraryCollapseKey(group));
}

function setLibraryCollapsed(group, collapsed) {
  if (state.libraryGroup === "none" || !group) return;
  const key = libraryCollapseKey(group);
  if (collapsed) state.libraryCollapsed.add(key);
  else state.libraryCollapsed.delete(key);
}

function saveLibraryViewPrefs() {
  try {
    localStorage.setItem(LIBRARY_SORT_KEY, JSON.stringify(state.librarySort));
    localStorage.setItem(LIBRARY_GROUP_KEY, state.libraryGroup);
  } catch { /* 忽略 */ }
}

function libraryQualityRank(item) {
  if (item.kind === "localfile") {
    const ext = String(item.ext || "").toLowerCase();
    if (/^(flac|wav|ape|alac|aiff?)$/.test(ext)) return 4;
    return item.quality === "128k" ? 2 : 3;
  }
  if (item.quality === "flac") return 4;
  if (item.quality === "320k") return 3;
  if (item.quality === "128k") return 2;
  return 1;
}

function librarySourceLabel(item) {
  return item.kind === "localfile" ? (item.folder || "本地") : sourceMeta(item.source).short;
}

function libraryAddedTime(item) {
  const time = Date.parse(item.addedAt || item.created_at || "");
  return Number.isFinite(time) ? time : 0;
}

function libraryGroupKey(item) {
  if (state.libraryGroup === "folder") {
    return item.kind === "localfile" ? (item.folder || "本地文件夹") : sourceMeta(item.source).name;
  }
  if (state.libraryGroup === "artist") return item.artist_text || "未知艺术家";
  return "";
}

function sortLibraryItems(items) {
  const { key, dir } = state.librarySort;
  const sign = dir === "asc" ? 1 : -1;
  const byTitle = (a, b) => libCompareText(a.title, b.title) || libCompareText(a.artist_text, b.artist_text);
  const comparators = {
    title: (a, b) => byTitle(a, b),
    quality: (a, b) => (libraryQualityRank(a) - libraryQualityRank(b)) || byTitle(a, b),
    source: (a, b) => libCompareText(librarySourceLabel(a), librarySourceLabel(b)) || byTitle(a, b),
    size: (a, b) => ((Number(a.size) || 0) - (Number(b.size) || 0)) || byTitle(a, b),
    added: (a, b) => (libraryAddedTime(a) - libraryAddedTime(b)) || byTitle(a, b),
  };
  const compare = comparators[key] || comparators.added;
  const sorted = items.slice().sort((a, b) => sign * compare(a, b));
  if (state.libraryGroup === "none") return sorted;
  const groupOrder = new Map();
  for (const item of sorted) {
    const group = libraryGroupKey(item);
    if (!groupOrder.has(group)) groupOrder.set(group, groupOrder.size);
  }
  return sorted.sort((a, b) => (groupOrder.get(libraryGroupKey(a)) - groupOrder.get(libraryGroupKey(b))) || (sign * compare(a, b)));
}

function filteredLibrary() {
  const keyword = state.libraryFilter.toLowerCase();
  let items;
  if (!keyword) {
    items = state.library;
  } else {
    if (indexedSongs !== state.library) {
      indexedSongs = state.library;
      searchTexts = indexedSongs.map(item => [item.title, item.artist_text, item.album || "", item.folder || "", item.relPath || ""].join(" ").toLowerCase());
    }
    items = indexedSongs.filter((_, i) => searchTexts[i].includes(keyword));
  }
  const tagFilter = state.libraryTagFilter;
  if (tagFilter) {
    items = items.filter((item) => item.kind === "localfile" && infoFilterMatch(item, tagFilter));
  }
  return sortLibraryItems(items);
}

/** 当前真正显示在列表里的歌曲：折叠起来的组、被筛选掉的都不算。 */
function visibleLibraryItems() {
  return libraryDisplayItems(filteredLibrary()).filter((entry) => entry && !entry.__group);
}

/* ---------- 歌曲信息状态：无标签 / 可疑标签 / 缺封面歌词 / 完整 ---------- */

const LIBRARY_INFO_FILTERS = [
  { value: "", label: "全部标签", icon: "ip-tag", tip: "显示全部本地引用歌曲" },
  { value: "needs", label: "待更新信息", icon: "ip-update", tip: "标签缺失或可疑，或者缺封面、缺歌词" },
  { value: "missing", label: "无标签", icon: "ip-forbid", tip: "文件里没有内嵌标题和歌手" },
  { value: "suspicious", label: "可疑标签", icon: "ip-caution", tip: "只标了一半，或歌手看起来像来源串" },
  { value: "incomplete", label: "缺封面/歌词", icon: "ip-picture", tip: "标签正常，但没有内嵌封面或歌词" },
  { value: "ok", label: "信息完整", icon: "ip-check", tip: "标签、封面、歌词都齐全" },
];
const LIBRARY_INFO_FILTER_VALUES = new Set(LIBRARY_INFO_FILTERS.map((item) => item.value));

/** 本地歌曲信息状态：missing 无标签 / suspicious 可疑标签 / incomplete 缺封面或歌词 / ok 完整。 */
function localInfoState(item) {
  if (!item || item.kind !== "localfile") return "";
  const tag = item.tagState || "";
  if (tag === "missing") return "missing";
  if (tag === "suspicious") return "suspicious";
  const hasCover = Boolean(item.cover || item.cover_url);
  const hasLyrics = Boolean(String(item.lrc || "").trim());
  if (!hasCover || !hasLyrics) return "incomplete";
  return "ok";
}

function infoFilterMatch(item, filter) {
  if (!filter) return true;
  const info = localInfoState(item);
  if (!info) return false;
  if (filter === "needs") return info !== "ok";
  return info === filter;
}

/** 本地引用歌曲里信息待更新的（无标签 / 可疑标签 / 缺封面 / 缺歌词），批量 MusicTag 的优先处理对象。 */
function pendingInfoItems() {
  return (state.library || []).filter((item) => item.kind === "localfile" && localInfoState(item) !== "ok");
}

/** 兼容旧名字：待处理标签即待更新信息。 */
function badTagItems() {
  return pendingInfoItems();
}

function infoFilterCounts() {
  const counts = { "": 0, needs: 0, missing: 0, suspicious: 0, incomplete: 0, ok: 0 };
  for (const item of state.library || []) {
    if (item.kind !== "localfile") continue;
    const info = localInfoState(item);
    if (!info) continue;
    counts[""] += 1;
    if (info !== "ok") counts.needs += 1;
    counts[info] = (counts[info] || 0) + 1;
  }
  return counts;
}

function librarySelectionKey(item) {
  return playlistSongKey(item) || "";
}

function pruneLibrarySelection(scope) {
  const alive = new Set((scope || state.library).map(librarySelectionKey).filter(Boolean));
  for (const key of [...state.selected]) if (!alive.has(key)) state.selected.delete(key);
  if (state.lastSelectedKey && !alive.has(state.lastSelectedKey)) state.lastSelectedKey = null;
}

function selectedLibraryItems() {
  const picked = state.selected;
  return visibleLibraryItems().filter((item) => picked.has(librarySelectionKey(item)));
}

function updateBatchBar() {
  const bar = $("#libBatchbar");
  if (!bar) return;
  const count = state.selected.size;
  bar.hidden = count === 0;
  const label = $("#libBatchCount");
  if (label) label.textContent = `已选 ${count} 首`;
  const ref = LocalFiles.isReference();
  const mtBtn = $("#batchMusicTagBtn");
  if (mtBtn) mtBtn.hidden = !(ref && state.musictagAvailable);
  const reloadBtn = $("#batchReloadBtn");
  if (reloadBtn) reloadBtn.hidden = !ref;
}

function syncSelectionUI() {
  const keys = visibleLibraryItems().map(librarySelectionKey).filter(Boolean);
  let checked = 0;
  for (const key of keys) if (state.selected.has(key)) checked += 1;
  $$("#libraryList .lib-row").forEach((row) => {
    const on = state.selected.has(row.dataset.key || "");
    row.classList.toggle("is-selected", on);
    const box = row.querySelector(".lib-check");
    if (box) box.checked = on;
  });
  const all = $("#libSelectAll");
  if (all) {
    all.checked = keys.length > 0 && checked === keys.length;
    all.indeterminate = checked > 0 && checked < keys.length;
    all.disabled = keys.length === 0;
  }
  updateBatchBar();
}

function selectAllLibrary(checked) {
  for (const item of visibleLibraryItems()) {
    const key = librarySelectionKey(item);
    if (!key) continue;
    if (checked) state.selected.add(key);
    else state.selected.delete(key);
  }
  state.lastSelectedKey = null;
  syncSelectionUI();
}

function handleLibraryCheck(box, event) {
  const row = box.closest(".lib-row");
  const key = row?.dataset.key || "";
  if (!key) return;
  const checked = box.checked;
  const order = visibleLibraryItems();
  const keys = order.map(librarySelectionKey);
  const index = keys.indexOf(key);
  const lastIndex = state.lastSelectedKey ? keys.indexOf(state.lastSelectedKey) : -1;
  if (event.shiftKey && lastIndex >= 0 && index >= 0 && lastIndex !== index) {
    const from = Math.min(lastIndex, index);
    const to = Math.max(lastIndex, index);
    for (let i = from; i <= to; i++) {
      if (checked) state.selected.add(keys[i]);
      else state.selected.delete(keys[i]);
    }
  } else if (checked) {
    state.selected.add(key);
  } else {
    state.selected.delete(key);
  }
  state.lastSelectedKey = key;
  syncSelectionUI();
}

async function handleBatchAction(event) {
  const button = event.target.closest("[data-batch]");
  if (!button) return;
  const action = button.dataset.batch;
  if (action === "clear") {
    state.selected.clear();
    state.lastSelectedKey = null;
    syncSelectionUI();
    return;
  }
  const items = selectedLibraryItems();
  if (!items.length) {
    toast("还没有选中歌曲", "点歌曲前面的复选框选择。", "info");
    return;
  }
  if (action === "play") {
    const list = items.filter((item) => item.exists !== false).map(deckTrackOf).filter(Boolean);
    if (!list.length) {
      toast("所选歌曲不可播放", "歌曲文件可能已经被删除。", "error");
      return;
    }
    startList(list, 0, true);
    return;
  }
  if (action === "musictag") {
    await startBatchMusicTag(items);
    return;
  }
  if (action === "reloadtags") {
    await reloadTagsBatch(items);
    return;
  }
  if (action === "addpl") {
    openAddToPlaylist(items.map(librarySelectionKey));
    return;
  }
  if (action === "remove") {
    const local = items.filter((item) => item.kind === "localfile");
    const remote = items.filter((item) => item.kind !== "localfile");
    const details = [];
    if (local.length) details.push(`${local.length} 首本地索引（只移除索引，不删除原文件）`);
    if (remote.length) details.push(`${remote.length} 首已下载歌曲（会删除本地下载文件）`);
    const ok = await confirmDialog(`移除选中的 ${items.length} 首？`, `将要${details.join("；")}。`, "移除");
    if (!ok) return;
    let removed = 0;
    let failed = 0;
    if (local.length) {
      try {
        const ids = local.map((item) => item.id);
        if (state.playing && state.playing.kind === "localfile" && ids.includes(state.playing.id)) closePlayer();
        await LocalFiles.remove(ids);
        const drop = new Set(ids);
        state.localSongs = state.localSongs.filter((entry) => !drop.has(entry.id));
        for (const item of local) state.selected.delete(librarySelectionKey(item));
        removed += local.length;
      } catch (error) {
        failed += local.length;
        toast("部分本地歌曲移除失败", error.message, "error");
      }
    }
    for (const item of remote) {
      try {
        if (state.playing && state.playing.kind === "library" && state.playing.id === item.id) {
          closePlayer();
          await new Promise((resolve) => setTimeout(resolve, 150));
        }
        await api(`api/library/${item.id}?delete_file=true`, { method: "DELETE" });
        state.remoteLibrary = state.remoteLibrary.filter((entry) => entry.id !== item.id);
        deck.list = deck.list.filter((track) => track.kind !== "library" || track.id !== item.id);
        if (state.playing) deck.index = deck.list.indexOf(state.playing);
        state.selected.delete(librarySelectionKey(item));
        removed += 1;
      } catch {
        failed += 1;
      }
    }
    rebuildLibrary();
    refreshLibraryStats();
    if (state.view === "library") renderLibrary();
    if (state.view === "playlists") renderPlaylists();
    if (state.view === "search") renderResults();
    toast(
      removed ? "已移除所选歌曲" : "没有移除任何歌曲",
      failed ? `成功 ${removed} 首 · 失败 ${failed} 首` : `共 ${removed} 首`,
      failed ? "error" : "success"
    );
  }
}

/* ---------- 分组折叠 / 标签筛选 / 批量 MusicTag ---------- */

function toggleLibraryGroup(group) {
  if (!group || state.libraryGroup === "none") return;
  setLibraryCollapsed(group, !isLibraryCollapsed(group));
  saveLibraryCollapsed();
  renderLibrary();
}

function allGroupsCollapsed() {
  const groups = new Set(filteredLibrary().map(libraryGroupKey));
  if (!groups.size) return false;
  for (const group of groups) if (!isLibraryCollapsed(group)) return false;
  return true;
}

function toggleAllLibraryGroups() {
  if (state.libraryGroup === "none") return;
  const collapse = !allGroupsCollapsed();
  for (const group of new Set(filteredLibrary().map(libraryGroupKey))) {
    setLibraryCollapsed(group, collapse);
  }
  saveLibraryCollapsed();
  renderLibrary();
}

function updateLibraryToolbar() {
  const ref = LocalFiles.isReference();
  const foldBtn = $("#libFoldAllBtn");
  if (foldBtn) {
    const show = state.libraryGroup !== "none" && state.library.length > 0;
    foldBtn.hidden = !show;
    if (show) {
      const collapsed = allGroupsCollapsed();
      foldBtn.textContent = collapsed ? "全部展开" : "全部折叠";
      foldBtn.title = collapsed ? "展开所有分组" : "折叠所有分组（重新打开仍记得）";
    }
  }
  const tagWrap = $("#libraryTagFilterWrap");
  if (tagWrap) tagWrap.hidden = !ref || state.localSongs.length === 0;
  updateLibraryTagFilterUI();
  const pickBtn = $("#libPickBadBtn");
  if (pickBtn) {
    const bad = pendingInfoItems();
    pickBtn.hidden = !ref || bad.length === 0;
    if (bad.length) {
      pickBtn.textContent = `选中待处理 (${bad.length})`;
      pickBtn.title = "选中所有信息待更新的本地歌曲（无标签 / 可疑标签 / 缺封面或歌词），方便批量交给 MusicTag 补齐";
    }
  }
}

/* ---------- 标签筛选：自定义下拉（IconPark 图标 + 数量） ---------- */

function buildTagFilterMenu() {
  const menu = $("#libraryTagFilterMenu");
  if (!menu || menu.childElementCount) return;
  for (const option of LIBRARY_INFO_FILTERS) {
    menu.append(
      el(
        "button",
        {
          type: "button",
          class: "lib-filter-option",
          role: "option",
          tabindex: "-1",
          dataset: { value: option.value },
          title: option.tip,
          "aria-selected": "false",
          onclick: () => setLibraryTagFilter(option.value),
        },
        icon(option.icon),
        el("span", { text: option.label }),
        el("span", { class: "lib-filter-count", text: "0" })
      )
    );
    if (option.value === "needs") menu.append(el("div", { class: "lib-filter-sep", "aria-hidden": "true" }));
  }
}

function updateLibraryTagFilterUI() {
  const current = LIBRARY_INFO_FILTERS.find((item) => item.value === state.libraryTagFilter) || LIBRARY_INFO_FILTERS[0];
  const label = $("#libraryTagFilterLabel");
  if (label) label.textContent = current.label;
  const iconUse = $("#libraryTagFilterIcon use");
  if (iconUse) iconUse.setAttribute("href", `#i-${current.icon}`);
  const btn = $("#libraryTagFilterBtn");
  if (btn) {
    btn.dataset.value = current.value;
    btn.title = `按歌曲信息状态筛选本地歌曲 · 当前：${current.label}（${current.tip}）`;
  }
  const menu = $("#libraryTagFilterMenu");
  if (!menu) return;
  const counts = infoFilterCounts();
  for (const option of menu.querySelectorAll(".lib-filter-option")) {
    const value = option.dataset.value || "";
    option.setAttribute("aria-selected", value === current.value ? "true" : "false");
    const badge = option.querySelector(".lib-filter-count");
    if (badge) badge.textContent = String(counts[value] ?? 0);
  }
}

function closeTagFilterMenu({ focus = false } = {}) {
  const menu = $("#libraryTagFilterMenu");
  const btn = $("#libraryTagFilterBtn");
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  btn?.setAttribute("aria-expanded", "false");
  if (focus) btn?.focus();
}

function openTagFilterMenu() {
  const menu = $("#libraryTagFilterMenu");
  const btn = $("#libraryTagFilterBtn");
  if (!menu || !btn || !menu.hidden) return;
  updateLibraryTagFilterUI();
  menu.hidden = false;
  btn.setAttribute("aria-expanded", "true");
  const options = [...menu.querySelectorAll(".lib-filter-option")];
  const active = options.find((option) => (option.dataset.value || "") === (state.libraryTagFilter || "")) || options[0];
  active?.focus();
}

function setLibraryTagFilter(value) {
  const next = LIBRARY_INFO_FILTER_VALUES.has(value) ? value : "";
  closeTagFilterMenu();
  if (state.libraryTagFilter === next) return;
  state.libraryTagFilter = next;
  pruneLibrarySelection(visibleLibraryItems());
  renderLibrary();
}

/* ---------- 曲库头部吸顶 ---------- */

let libraryStickyFrame = 0;

function updateLibrarySticky() {
  const wrap = $("#libSticky");
  if (!wrap) return;
  const topbar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--topbar")) || 0;
  const rect = wrap.getBoundingClientRect();
  const stuck = state.view === "library" && window.scrollY > 2 && rect.top <= topbar + 1.5;
  wrap.classList.toggle("is-stuck", stuck);
}

function initLibrarySticky() {
  const schedule = () => {
    if (libraryStickyFrame) return;
    libraryStickyFrame = requestAnimationFrame(() => {
      libraryStickyFrame = 0;
      updateLibrarySticky();
    });
  };
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule);
}

function pickBadTagItems() {
  const bad = pendingInfoItems();
  if (!bad.length) {
    toast("没有待更新的歌曲", "本地歌曲的标签、封面和歌词看起来都齐了。", "info");
    return;
  }
  state.libraryFilter = "";
  const input = $("#libraryFilter");
  if (input) input.value = "";
  state.libraryTagFilter = "";
  closeTagFilterMenu();
  // 清理可能挡住它们的筛选和折叠，保证全部可见、可批量操作。
  if (state.libraryGroup !== "none") {
    for (const item of bad) setLibraryCollapsed(libraryGroupKey(item), false);
    saveLibraryCollapsed();
  }
  const counts = { missing: 0, suspicious: 0, incomplete: 0 };
  for (const item of bad) {
    const info = localInfoState(item);
    counts[info] = (counts[info] || 0) + 1;
  }
  const parts = [];
  if (counts.missing) parts.push(`无标签 ${counts.missing}`);
  if (counts.suspicious) parts.push(`可疑标签 ${counts.suspicious}`);
  if (counts.incomplete) parts.push(`缺封面/歌词 ${counts.incomplete}`);
  state.selected = new Set(bad.map(librarySelectionKey).filter(Boolean));
  state.lastSelectedKey = null;
  renderLibrary();
  syncSelectionUI();
  toast(
    "已选中待更新信息的歌曲",
    `共 ${bad.length} 首（${parts.join(" · ")}）。可在底部批量栏点「MusicTag 批量匹配」一次交给 MusicTag 补齐。`,
    "success",
    5600
  );
  $("#libBatchbar")?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
}

function applyMusicTagUpdates(updates) {
  const list = (updates || []).filter((item) => item && item.id);
  if (!list.length) return;
  const byId = new Map(list.map((item) => [String(item.id), item]));
  let lyricsChanged = false;
  state.localSongs = (state.localSongs || []).map((entry) => {
    const next = byId.get(String(entry.id));
    return next ? { ...entry, ...next, kind: "localfile" } : entry;
  });
  if (Array.isArray(deck?.list)) {
    for (const entry of deck.list) {
      if (!entry || entry.kind !== "localfile") continue;
      const next = byId.get(String(entry.id));
      if (!next) continue;
      if (String(entry.lrc || "") !== String(next.lrc || "")) lyricsChanged = true;
      Object.assign(entry, next);
    }
  }
  if (state.playing && state.playing.kind === "localfile") {
    const next = byId.get(String(state.playing.id));
    if (next) {
      if (String(state.playing.lrc || "") !== String(next.lrc || "")) lyricsChanged = true;
      Object.assign(state.playing, next);
      if (typeof showTitle === "function") showTitle(state.playing);
    }
  }
  rebuildLibrary();
  updateLibrarySummary();
  if (typeof refreshLibraryStats === "function") refreshLibraryStats();
  if (lyricsChanged && typeof loadLyrics === "function") loadLyrics("", { force: true });
  if (state.view === "library") renderLibrary();
  if (state.view === "playlists") renderPlaylists();
}

const MUSIC_TAG_PENDING_KEY = "musicdock.musictag.pending.v1";
const MT_WATCH_INTERVAL = 2500;
const MT_WATCH_MAX_MS = 20 * 60 * 1000;
const MT_WATCH_IDLE_STOP_MS = 90 * 1000;

function readMusicTagPending() {
  try {
    const data = JSON.parse(localStorage.getItem(MUSIC_TAG_PENDING_KEY) || "null");
    if (!data || !Array.isArray(data.ids) || !data.ids.length) return null;
    const startedAt = Number(data.startedAt) || Date.now();
    return {
      ids: data.ids.map(String).filter(Boolean),
      startedAt,
      lastChangeAt: Number(data.lastChangeAt) || startedAt,
      readback: Number(data.readback) || 0,
    };
  } catch {
    return null;
  }
}

function saveMusicTagPending(data) {
  try {
    if (data) localStorage.setItem(MUSIC_TAG_PENDING_KEY, JSON.stringify(data));
    else localStorage.removeItem(MUSIC_TAG_PENDING_KEY);
  } catch { /* 忽略 */ }
}

function syncMusicTagPending() {
  const watch = state.musicTagWatch;
  if (!watch) return saveMusicTagPending(null);
  saveMusicTagPending({
    ids: watch.ids,
    startedAt: watch.startedAt,
    lastChangeAt: watch.lastChangeAt,
    readback: watch.readback,
  });
}

function renderMusicTagWatch(running) {
  const bar = $("#mtWatchBar");
  const detail = $("#mtWatchDetail");
  const watch = state.musicTagWatch;
  if (!bar || !detail) return;
  if (!watch) {
    bar.hidden = true;
    return;
  }
  if (typeof running === "boolean") watch.running = running;
  bar.hidden = false;
  const status = watch.running === false ? "MusicTag 已退出，继续监听文件变化" : "等待在 MusicTag 里保存后自动读回";
  detail.textContent = `已交给 MusicTag ${watch.ids.length} 首 · ${status} · 已读回 ${watch.readback} 首`;
}

function startMusicTagWatch(ids, options = {}) {
  const list = [...new Set((ids || []).map(String).filter(Boolean))];
  if (!list.length) return;
  if (state.musicTagWatch) clearTimeout(state.musicTagWatch.timer);
  const now = Date.now();
  state.musicTagWatch = {
    ids: list,
    startedAt: Number(options.startedAt) || now,
    lastChangeAt: Number(options.lastChangeAt) || now,
    readback: Number(options.readback) || 0,
    running: typeof options.running === "boolean" ? options.running : true,
    busy: false,
    stopped: false,
    timer: 0,
  };
  syncMusicTagPending();
  renderMusicTagWatch();
  scheduleMusicTagPoll(1800);
}

function scheduleMusicTagPoll(delay = MT_WATCH_INTERVAL) {
  const watch = state.musicTagWatch;
  if (!watch || watch.stopped) return;
  clearTimeout(watch.timer);
  watch.timer = setTimeout(() => pollMusicTagWatch(), delay);
}

function stopMusicTagWatch() {
  const watch = state.musicTagWatch;
  if (!watch) return;
  clearTimeout(watch.timer);
  watch.stopped = true;
  state.musicTagWatch = null;
  saveMusicTagPending(null);
  renderMusicTagWatch();
}

function finishMusicTagWatch(reason) {
  const watch = state.musicTagWatch;
  if (!watch) return;
  const readback = watch.readback;
  stopMusicTagWatch();
  if (reason === "closed") {
    toast(
      readback ? "MusicTag 已关闭，标签已同步" : "MusicTag 已关闭",
      readback
        ? `监听期间共读回 ${readback} 首歌曲的标签修改。`
        : "没有检测到标签变化。如果刚在 MusicTag 里保存过，可点「读回标签」或重新扫描文件夹。",
      readback ? "success" : "info",
      5600
    );
  } else if (reason === "timeout") {
    toast("已停止监听 MusicTag", readback ? `期间共读回 ${readback} 首。` : "20 分钟内没有检测到保存。", "info", 4600);
  }
}

async function pollMusicTagWatch() {
  const watch = state.musicTagWatch;
  if (!watch || watch.stopped || watch.busy) return;
  watch.busy = true;
  try {
    const result = await LocalFiles.reloadChanged(watch.ids);
    if (state.musicTagWatch !== watch || watch.stopped) return;
    if (result.updated.length) {
      applyMusicTagUpdates(result.updated);
      watch.readback += result.updated.length;
      watch.lastChangeAt = Date.now();
      syncMusicTagPending();
      toast("已读回 MusicTag 的修改", `更新了 ${result.updated.length} 首标签`, "success", 3200);
    }
    renderMusicTagWatch(result.running);
    const now = Date.now();
    if (now - watch.startedAt > MT_WATCH_MAX_MS) {
      finishMusicTagWatch("timeout");
      return;
    }
    if (!result.running && now - watch.lastChangeAt > MT_WATCH_IDLE_STOP_MS) {
      finishMusicTagWatch("closed");
      return;
    }
    scheduleMusicTagPoll();
  } catch {
    if (state.musicTagWatch !== watch || watch.stopped) return;
    if (Date.now() - watch.startedAt > MT_WATCH_MAX_MS) finishMusicTagWatch("timeout");
    else scheduleMusicTagPoll();
  } finally {
    if (state.musicTagWatch === watch) watch.busy = false;
  }
}

async function initMusicTagSupport() {
  if (LocalFiles.isReference()) {
    try {
      state.musictagAvailable = await LocalFiles.musicTagAvailable();
    } catch {
      state.musictagAvailable = false;
    }
  } else {
    state.musictagAvailable = false;
  }
  updateBatchBar();
  const pending = readMusicTagPending();
  if (pending && Date.now() - pending.startedAt < MT_WATCH_MAX_MS) {
    startMusicTagWatch(pending.ids, {
      startedAt: pending.startedAt,
      lastChangeAt: pending.lastChangeAt,
      readback: pending.readback,
    });
  } else if (pending) {
    saveMusicTagPending(null);
  }
}

async function startBatchMusicTag(items) {
  if (!LocalFiles.isReference()) {
    toast("仅桌面版支持", "浏览器版里没有原文件位置，不能交给 MusicTag 批量处理。", "info", 4200);
    return;
  }
  const local = items.filter((item) => item.kind === "localfile" && item.exists !== false);
  const skipped = items.length - local.length;
  if (!local.length) {
    toast(
      "所选里没有本地歌曲",
      skipped ? `其中 ${skipped} 首是网络下载的歌曲，可以右键单首用 MusicTag 编辑。` : "请选择本地文件夹里的歌曲。",
      "info",
      4400
    );
    return;
  }
  if (!state.musictagAvailable) {
    toast("没有找到 MusicTag", "请确认 MusicTag 已安装在 D:\\tools\\MusicTag。", "error", 5000);
    return;
  }
  const lines = [
    `会把这 ${local.length} 首的原文件交给 MusicTag。`,
    "在 MusicTag 里执行「自动匹配并保存」会直接改写原文件标签（标题、歌手、专辑、封面、歌词等），不可撤销。",
    "建议优先处理「无标签 / 可疑标签」的歌曲。",
  ];
  if (skipped) lines.push(`另有 ${skipped} 首网络下载的歌曲不会交给 MusicTag，可右键单首用 MusicTag 编辑。`);
  const ok = await confirmDialog(`用 MusicTag 批量匹配 ${local.length} 首？`, lines.join(" "), "交给 MusicTag");
  if (!ok) return;
  try {
    const result = await LocalFiles.musicTagBatch(local.map((item) => item.id));
    const count = Number(result?.count) || local.length;
    startMusicTagWatch(local.map((item) => item.id), { running: true });
    toast(
      "已交给 MusicTag",
      `共 ${count} 首。在 MusicTag 里匹配并保存后，音乐坞会自动读回标签，无需手动操作。`,
      "success",
      5600
    );
  } catch (error) {
    toast("无法批量启动 MusicTag", error?.message || "请确认 MusicTag 已安装。", "error", 5200);
  }
}

async function reloadTagsBatch(items) {
  if (!LocalFiles.isReference()) return;
  const local = items.filter((item) => item.kind === "localfile" && item.exists !== false);
  if (!local.length) {
    toast("所选里没有本地歌曲", "网络下载的歌曲可以右键单首「从文件重新读取标签」。", "info", 4200);
    return;
  }
  const ok = await confirmDialog(
    `从原文件读回 ${local.length} 首标签？`,
    "会用原文件里的标题、歌手、专辑、封面和歌词刷新索引（只更新索引，不改动原文件）。",
    "读回标签"
  );
  if (!ok) return;
  try {
    const result = await LocalFiles.reloadChanged(local.map((item) => item.id), true);
    applyMusicTagUpdates(result.updated);
    toast(
      result.updated.length ? "已读回标签" : "没有读到变化",
      `检查 ${result.checked} 首，更新 ${result.updated.length} 首。`,
      result.updated.length ? "success" : "info"
    );
  } catch (error) {
    toast("读回标签失败", error?.message || "请稍后再试", "error");
  }
}

let remoteLibraryPromise = null;

function rebuildLibrary() {
  const remote = (state.remoteLibrary || []).map((item) => ({ ...item, kind: "library" }));
  const local = (state.localSongs || []).map((item) => ({ ...item, kind: "localfile" }));
  const merged = [...remote, ...local];
  merged.sort((a, b) => String(b.created_at || b.addedAt || "").localeCompare(String(a.created_at || a.addedAt || "")));
  state.library = merged;
  indexedSongs = null;
  searchTexts = [];
}

async function ensureRemoteLibrary(force = false) {
  if (state.remoteLoaded && !force) return state.remoteLibrary;
  if (remoteLibraryPromise && !force) return remoteLibraryPromise;
  remoteLibraryPromise = (async () => {
    const payload = await api("api/library?limit=1000");
    state.remoteLibrary = payload.items || [];
    state.remoteLibraryStats = payload.stats || { count: state.remoteLibrary.length, size: 0 };
    state.remoteLoaded = true;
    rebuildLibrary();
    updateLibrarySummary();
    return state.remoteLibrary;
  })();
  try {
    return await remoteLibraryPromise;
  } finally {
    remoteLibraryPromise = null;
  }
}

async function loadLocalLibrary() {
  try {
    state.localSongs = await LocalFiles.allMeta();
  } catch (error) {
    state.localSongs = [];
    console.warn("本地文件夹索引不可用", error);
  }
  rebuildLibrary();
  updateLibrarySummary();
}

async function loadLibrary() {
  const request = ++libraryRequest;
  const container = $("#libraryList");
  if (!state.library.length) {
    container.replaceChildren(...Array.from({ length: 4 }, () => skeletonRow(0)));
  }
  try {
    await ensureRemoteLibrary(true);
    if (request !== libraryRequest) return;
    updateLibrarySummary();
    if (state.view === "library") renderLibrary();
    else if (state.view === "playlists") renderPlaylists();
  } catch (error) {
    if (state.view !== "library" || request !== libraryRequest) return;
    libraryWindow.clear();
    container.replaceChildren(el("p", { class: "queue-empty", text: `曲库加载失败：${error.message}` }));
  }
}

function buildLibraryHead() {
  const sort = state.librarySort;
  const sortButton = (key, label) => {
    const active = sort.key === key;
    return el(
      "button",
      {
        type: "button",
        class: `lib-sort${active ? " is-active" : ""}`,
        dataset: { sort: key },
        title: active ? `按${label}排序（点击切换升降序）` : `按${label}排序`,
        "aria-label": `按${label}排序${active ? (sort.dir === "asc" ? "，当前升序" : "，当前降序") : ""}`,
      },
      el("span", { text: label }),
      el("span", { class: "lib-sort-arrow", text: active ? (sort.dir === "asc" ? "↑" : "↓") : "" })
    );
  };
  return el(
    "div",
    { class: "lib-head" },
    el(
      "span",
      { class: "lib-col-song" },
      el("input", {
        type: "checkbox",
        id: "libSelectAll",
        class: "lib-check lib-check-all",
        title: "全选当前列表",
        "aria-label": "全选当前列表",
      }),
      sortButton("title", "歌曲")
    ),
    sortButton("quality", "音质"),
    sortButton("source", "音源"),
    sortButton("size", "大小"),
    sortButton("added", "加入时间"),
    el("span", { class: "lib-head-actions", text: "操作" })
  );
}

function renderLibrary() {
  const container = $("#libraryList");
  const items = filteredLibrary();
  pruneLibrarySelection(visibleLibraryItems());
  updateLibraryToolbar();
  if (!items.length) {
    libraryWindow.clear();
    updateBatchBar();
    container.append(
      el(
        "div",
        { class: "library-empty" },
        el("h2", { text: state.library.length ? "没有匹配的曲目" : "曲库还是空的" }),
        el("p", {
          text: state.library.length
            ? "换个筛选词试试。"
            : LocalFiles.isReference()
              ? "去搜索页下载歌曲，或把音乐文件夹直接拖进窗口，也可以点「添加文件夹」建立引用索引（只记路径，不复制音频）。"
              : "去搜索页下载歌曲，或把音乐文件夹直接拖进窗口，也可以点「导入文件夹」收进曲库。",
        }),
        state.library.length
          ? null
          : el(
              "div",
              { class: "empty-actions" },
              el(
                "button",
                { class: "btn btn-primary", type: "button", onclick: () => switchView("search") },
                "去搜索"
              ),
              el(
                "button",
                { class: "btn btn-ghost", type: "button", onclick: triggerImportFolder },
                icon("folder"),
                LocalFiles.isReference() ? "添加文件夹" : "导入文件夹"
              )
            ),
        state.library.length
          ? null
          : el("p", {
              class: "library-empty-tip",
              text: LocalFiles.isReference()
                ? "支持 MP3 / FLAC / M4A / WAV / OGG；同名 .lrc 歌词与内嵌封面/歌词会读入索引，音频留在原文件夹"
                : "支持 MP3 / FLAC / M4A / WAV / OGG，同名 .lrc 歌词和内嵌封面会一起入库",
            })
      )
    );
    return;
  }
  libraryWindow.show(libraryDisplayItems(items), buildLibraryHead);
  syncSelectionUI();
}

function libraryDisplayItems(items) {
  if (state.libraryGroup === "none") return items.slice();
  const counts = new Map();
  for (const item of items) {
    const group = libraryGroupKey(item);
    counts.set(group, (counts.get(group) || 0) + 1);
  }
  // 输入筛选词（或按标签筛选）时忽略折叠，强制显示匹配项；清空后恢复原来的折叠状态。
  const forcedOpen = Boolean(state.libraryFilter.trim() || state.libraryTagFilter);
  const display = [];
  let current = null;
  for (const item of items) {
    const group = libraryGroupKey(item);
    if (group !== current) {
      current = group;
      display.push({
        __group: group,
        __count: counts.get(group) || 0,
        __collapsed: !forcedOpen && isLibraryCollapsed(group),
      });
    }
    if (!forcedOpen && isLibraryCollapsed(group)) continue;
    display.push(item);
  }
  return display;
}

let libraryLocate = { token: 0, timer: 0, clear: 0 };

/** 从播放条点过来：切到曲库、清掉会挡住它的筛选，滚动到这一首并闪烁高亮。 */
async function locateInLibrary(track) {
  if (!track || !["library", "localfile"].includes(track.kind)) return false;
  const token = ++libraryLocate.token;
  clearTimeout(libraryLocate.clear);
  if (state.libraryFilter) {
    state.libraryFilter = "";
    const input = $("#libraryFilter");
    if (input) input.value = "";
  }
  if (state.view !== "library") switchView("library");
  else renderLibrary();
  try { await ensureRemoteLibrary(); } catch { /* 离线时用已缓存曲库 */ }
  if (token !== libraryLocate.token) return false;
  const sameSong = (entry) => Boolean(entry)
    && (entry.kind === "localfile") === (track.kind === "localfile")
    && String(entry.id) === String(track.id);
  let item = state.library.find(sameSong);
  if (!item) {
    try { await ensureRemoteLibrary(true); } catch { /* 忽略刷新失败 */ }
    if (token !== libraryLocate.token) return false;
    item = state.library.find(sameSong);
  }
  if (!item) return false;
  // 目标在折叠的组里时先展开该组，保证能滚动定位到它。
  if (state.libraryGroup !== "none") {
    const group = libraryGroupKey(item);
    if (isLibraryCollapsed(group)) {
      setLibraryCollapsed(group, false);
      saveLibraryCollapsed();
    }
  }
  renderLibrary();
  const display = libraryDisplayItems(filteredLibrary());
  const index = display.indexOf(item);
  if (index < 0) return false;
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const scrollToY = (y) => window.scrollTo({ top: Math.max(0, y), behavior: reduceMotion ? "instant" : "smooth" });
  // 虚拟列表按索引估算落点，等行挂载后再按真实位置居中一次。
  const bodyTop = libraryWindow.body.getBoundingClientRect().top + window.scrollY;
  scrollToY(bodyTop + index * 69 - (innerHeight - 69) / 2);
  const key = librarySelectionKey(item);
  const started = performance.now();
  return await new Promise((resolve) => {
    const tick = () => {
      if (token !== libraryLocate.token || state.view !== "library") { resolve(false); return; }
      const rows = $$("#libraryList .lib-row[data-key]");
      const row = rows.find((node) => node.dataset.key === key);
      if (row) {
        rows.forEach((node) => node.classList.toggle("is-located", node === row));
        scrollToY(row.getBoundingClientRect().top + window.scrollY - (innerHeight - row.offsetHeight) / 2);
        libraryLocate.clear = setTimeout(() => row.classList.remove("is-located"), 3000);
        resolve(true);
        return;
      }
      if (performance.now() - started > 2000) { resolve(false); return; }
      libraryLocate.timer = setTimeout(tick, 90);
    };
    libraryLocate.timer = setTimeout(tick, reduceMotion ? 40 : 240);
  });
}

function libraryQuality(item) {
  if (item.kind === "localfile") {
    const ext = String(item.ext || "").toUpperCase();
    const lossless = item.quality === "flac" || /^(FLAC|WAV|APE|ALAC|AIFF?)$/.test(ext);
    return { cls: lossless ? "flac" : (item.quality || "unknown"), text: lossless ? "无损" : (ext || "本地") };
  }
  return {
    cls: item.quality || "unknown",
    text: item.quality === "flac" ? "无损" : item.quality === "320k" ? "320K" : item.quality === "128k" ? "128K" : "未知",
  };
}

function libraryRow(item) {
  if (item && item.__group) {
    const collapsed = Boolean(item.__collapsed);
    return el(
      "div",
      {
        class: `lib-group-row${collapsed ? " is-collapsed" : ""}`,
        dataset: { group: item.__group },
        role: "button",
        tabindex: "0",
        "aria-expanded": collapsed ? "false" : "true",
        title: collapsed ? "展开这一组" : "折叠这一组",
      },
      el("span", { class: "lib-group-arrow", "aria-hidden": "true" }),
      el("span", { class: "lib-group-name", text: item.__group }),
      el("span", { class: "lib-group-count", text: `${item.__count || 0} 首` }),
      collapsed ? el("span", { class: "lib-group-more", text: "已折叠 · 点击展开" }) : null
    );
  }
  const local = item.kind === "localfile";
  const infoState = local ? localInfoState(item) : "";
  const liked = typeof isTrackLiked === "function" && isTrackLiked(item);
  const meta = local ? sourceMeta("localfolder") : sourceMeta(item.source);
  const quality = libraryQuality(item);
  const key = librarySelectionKey(item);
  const sourceLabel = librarySourceLabel(item);
  const row = el("div", { class: `lib-row${local ? " is-local" : ""}`, dataset: { id: String(item.id), key }, tabindex: "0" });
  const date = String(item.created_at || item.addedAt || "").replace("T", " ").slice(0, 16);
  row.append(
    el(
      "div",
      { class: "track-main" },
      el("input", {
        type: "checkbox",
        class: "lib-check",
        "aria-label": `选择 ${item.title}`,
        title: "选择（按住 Shift 可连选）",
      }),
      local
        ? coverNode({ cover_url: item.cover || item.cover_url || "" }, "cover")
        : coverNode({ cover_url: item.cover_url }, "cover"),
      el(
        "div",
        { class: "track-text" },
        el("span", { class: "t-title", text: item.title, title: item.title }),
        el(
          "span",
          { class: "t-artist" },
          item.artist_text || "未知艺术家",
          local && item.tagState === "missing"
            ? el("span", {
                class: "lib-tagflag",
                text: " · 无标签",
                title: "音频文件里没有标题/歌手标签，目前显示的是按文件名猜的",
              })
            : null,
          local && item.tagState === "suspicious"
            ? el("span", {
                class: "lib-tagflag is-suspicious",
                text: " · 可疑标签",
                title: "标签不完整或疑似来源串，建议用 MusicTag 匹配",
              })
            : null,
          local && infoState === "incomplete"
            ? el("span", {
                class: "lib-tagflag is-incomplete",
                text: " · 缺封面/歌词",
                title: "标签正常，但音频里没有内嵌封面或歌词；可勾选后批量交给 MusicTag 补齐",
              })
            : null,
          item.exists === false ? el("span", { class: "lib-missing", text: local ? " · 文件已不在" : " · 文件已丢失" }) : null
        )
      )
    ),
    el(
      "div",
      {},
      el("span", {
        class: `badge q-${quality.cls}`,
        text: quality.text,
      })
    ),
    el(
      "div",
      { class: "lib-source" },
      el(
        "span",
        { class: "source-pill", title: local ? (item.relPath || item.folder || "") : meta.name },
        el("span", { class: "dot", style: `--c:${safeColor(meta.accent)}` }),
        sourceLabel
      )
    ),
    el("div", { class: "lib-size", text: fmtBytes(item.size) }),
    el("div", { class: "lib-date", text: date, title: local ? "导入时间" : "下载时间" }),
    el(
      "div",
      { class: "row-actions" },
      el(
        "button",
        {
          type: "button",
          class: `row-btn lib-like-btn${liked ? " is-liked" : ""}`,
          dataset: { lib: "like", id: String(item.id) },
          title: liked ? "取消喜欢（从「我喜欢」移除）" : "喜欢（加入「我喜欢」歌单）",
          "aria-label": liked ? `取消喜欢 ${item.title}` : `喜欢 ${item.title}`,
          "aria-pressed": liked ? "true" : "false",
        },
        icon(liked ? "heart-fill" : "heart")
      ),
      el(
        "button",
        { type: "button", class: "row-btn", dataset: { lib: "play", id: String(item.id) }, title: "播放", "aria-label": `播放 ${item.title}` },
        icon("play")
      ),
      el(
        "button",
        { type: "button", class: "row-btn", dataset: { lib: "addpl", id: String(item.id) }, title: "添加到歌单", "aria-label": `把 ${item.title} 添加到歌单` },
        icon("plus")
      ),
      local
        ? (item.cover || item.cover_url
            ? el("button", { type: "button", class: "row-btn", dataset: { lib: "cover", id: String(item.id) }, title: "保存专辑封面", "aria-label": "保存专辑封面" }, icon("download"))
            : null)
        : el(
            "button",
            { type: "button", class: "row-btn", dataset: { lib: "cover", id: String(item.id) }, title: "下载专辑封面", "aria-label": "下载专辑封面" },
            icon("download")
          ),
      local && !LocalFiles.isReference()
        ? null
        : el(
            "button",
            { type: "button", class: "row-btn", dataset: { lib: "reveal", id: String(item.id) }, title: state.isWindows ? "在资源管理器中显示" : state.isMac ? "在 Finder 中显示" : "在文件管理器中显示", "aria-label": "在文件夹中显示" },
            icon("folder")
          ),
      el(
        "button",
        { type: "button", class: "row-btn row-btn-danger", dataset: { lib: "delete", id: String(item.id) }, title: local ? "从曲库移除（不删原文件）" : "删除", "aria-label": local ? "从曲库移除" : "删除" },
        icon("trash")
      )
    )
  );
  return row;
}

function coverFilename(header, fallback) {
  if (!header) return fallback;
  const utf8 = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      return fallback;
    }
  }
  const plain = header.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1] : fallback;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function dataUrlToBlob(dataUrl) {
  const [head, body = ""] = String(dataUrl).split(",");
  const mime = head.match(/data:([^;]+)/)?.[1] || "image/jpeg";
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function handleLibraryAction(event) {
  const selectAll = event.target.closest(".lib-check-all");
  if (selectAll) {
    selectAllLibrary(selectAll.checked);
    return;
  }
  const sortButton = event.target.closest(".lib-sort");
  if (sortButton) {
    const key = sortButton.dataset.sort;
    if (!LIBRARY_SORT_KEYS.includes(key)) return;
    if (state.librarySort.key === key) {
      state.librarySort.dir = state.librarySort.dir === "asc" ? "desc" : "asc";
    } else {
      state.librarySort = { key, dir: key === "title" || key === "source" ? "asc" : "desc" };
    }
    saveLibraryViewPrefs();
    renderLibrary();
    return;
  }
  const box = event.target.closest(".lib-check");
  if (box) {
    handleLibraryCheck(box, event);
    return;
  }
  const groupRow = event.target.closest(".lib-group-row");
  if (groupRow) {
    toggleLibraryGroup(groupRow.dataset.group || "");
    return;
  }
  const row = event.target.closest(".lib-row");
  if (!row) return;
  const rawId = row.dataset.id;
  const item = state.library.find((entry) => String(entry.id) === rawId);
  if (!item) return;
  const button = event.target.closest("[data-lib]");
  if (!button) {
    // 整行单击即播放（从该曲开始，以当前筛选/排序后的列表为队列）。
    playLibraryItem(item);
    return;
  }
  const act = button.dataset.lib;
  if (act === "like") {
    if (typeof toggleTrackLike === "function") toggleTrackLike(item);
    return;
  }
  if (act === "play") {
    playLibraryItem(item);
    return;
  }
  if (act === "addpl") {
    openAddToPlaylist([playlistSongKey(item)]);
    return;
  }
  if (act === "cover") {
    if (item.kind === "localfile") {
      let coverBlob = null;
      try {
        if (item.cover) coverBlob = dataUrlToBlob(item.cover);
        else if (item.cover_url) {
          const response = await fetch(item.cover_url);
          if (!response.ok) throw new Error("没有取到封面");
          coverBlob = await response.blob();
        }
      } catch { coverBlob = null; }
      if (!coverBlob) {
        toast("这首没有可用封面", "音频文件里没有内嵌封面。", "error");
        return;
      }
      try {
        triggerBlobDownload(coverBlob, `${item.artist_text} - ${item.title}.jpg`);
        toast("封面已保存", item.title, "success");
      } catch {
        toast("封面保存失败", "内嵌封面数据可能已损坏。", "error");
      }
      return;
    }
    try {
      const response = await fetch(`api/library/${item.id}/cover`);
      if (!response.ok) {
        let detail = "这首没有可用封面";
        try {
          detail = (await response.json()).detail || detail;
        } catch {}
        throw new Error(detail);
      }
      const blob = await response.blob();
      triggerBlobDownload(
        blob,
        coverFilename(response.headers.get("Content-Disposition"), `${item.artist_text} - ${item.title}.jpg`)
      );
      toast("封面已保存", item.title, "success");
    } catch (error) {
      toast("没有取到封面", error.message, "error");
    }
    return;
  }
  if (act === "reveal") {
    if (item.kind === "localfile") {
      if (!LocalFiles.isReference()) {
        toast("浏览器版没有原文件位置", "本地副本存在浏览器存储里；桌面版可直接在资源管理器中定位原文件。", "info", 3600);
        return;
      }
      try {
        await LocalFiles.reveal(item.id);
      } catch (error) {
        toast("无法定位原文件", error?.message || "原文件可能已被移动或删除", "error");
      }
      return;
    }
    try {
      await api(`api/library/${item.id}/reveal`, { method: "POST", body: "{}" });
    } catch (error) {
      toast("无法定位文件", error.message, "error");
    }
    return;
  }
  if (act === "delete") {
    if (item.kind === "localfile") {
      const ok = await confirmDialog(
        "从曲库移除这首？",
        `会把「${item.title}」从本地文件夹索引里移除，原文件夹里的音频不会被删除。`,
        "移除"
      );
      if (!ok) return;
      try {
        if (state.playing && state.playing.kind === "localfile" && state.playing.id === item.id) closePlayer();
        await LocalFiles.remove(item.id);
        state.localSongs = state.localSongs.filter((entry) => entry.id !== item.id);
        rebuildLibrary();
        updateLibrarySummary();
        if (state.view === "library") renderLibrary();
        if (state.view === "playlists") renderPlaylists();
        toast("已从曲库移除", item.title, "success");
      } catch (error) {
        toast("移除失败", error.message, "error");
      }
      return;
    }
    const ok = await confirmDialog(
      "删除这首？",
      `会同时删除本地文件「${item.title}」。这个操作不能撤销。`
    );
    if (!ok) return;
    // Windows 上正在播放的文件被播放器占着，直接删会失败；
    // 先关掉播放器把文件句柄放掉，等一小会儿再发删除请求。
    if (state.playing && state.playing.kind === "library" && state.playing.id === item.id) {
      closePlayer();
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    try {
      await api(`api/library/${item.id}?delete_file=true`, { method: "DELETE" });
      state.remoteLibrary = state.remoteLibrary.filter((entry) => entry.id !== item.id);
      deck.list = deck.list.filter(track => track.kind !== "library" || track.id !== item.id);
      if (state.playing) deck.index = deck.list.indexOf(state.playing);
      rebuildLibrary();
      renderLibrary();
      refreshLibraryStats();
      if (state.view === "playlists") renderPlaylists();
      toast("已删除", item.title, "success");
    } catch (error) {
      toast("删除失败", error.message, "error");
    }
  }
}

/* ---------- 导入本地文件夹 ---------- */

async function importFolderFiles(files, { rescanFolder = "" } = {}) {
  if (state.localImporting) {
    toast("正在导入", "请等当前文件夹处理完。", "info", 2200);
    return;
  }
  state.localImporting = true;
  const folderLabel = (files[0]?.webkitRelativePath || "").split("/")[0] || "所选文件夹";
  const effectiveRescan = Boolean(rescanFolder)
    && folderLabel === rescanFolder
    && String(files[0]?.webkitRelativePath || "").includes("/");
  if (rescanFolder && !effectiveRescan) {
    toast("文件夹不一致", `要重新扫描的是「${rescanFolder}」，这次按新文件夹导入。`, "info", 3000);
  }
  let cancelled = false;
  const bar = el("span");
  const line = el("p", { class: "import-line", text: effectiveRescan ? "准备重新扫描文件夹…" : "准备扫描文件夹…" });
  const detail = el("p", { class: "import-detail", text: "" });
  const body = el(
    "div",
    { class: "import-box" },
    el("p", { class: "import-folder", text: folderLabel }),
    line,
    el("div", { class: "import-bar" }, bar),
    detail
  );
  const cancelBtn = el(
    "button",
    {
      class: "btn btn-ghost",
      type: "button",
      onclick: () => {
        if (cancelled) return;
        cancelled = true;
        cancelBtn.disabled = true;
        line.textContent = "正在取消…";
      },
    },
    "取消"
  );
  openModal({
    title: effectiveRescan ? "重新扫描文件夹" : "导入本地文件夹",
    body,
    footer: [cancelBtn],
  });
  const alive = () => body.isConnected;
  try {
    const result = await LocalFiles.scanFiles(files, {
      rescanFolder: effectiveRescan ? rescanFolder : "",
      shouldCancel: () => cancelled,
      onProgress(done, total, name, skipped) {
        if (!alive()) return;
        line.textContent = `${effectiveRescan ? "正在同步" : "正在读取"} ${done}/${total}${skipped ? ` · 已跳过重复/未变 ${skipped} 首` : ""}`;
        detail.textContent = name;
        bar.style.width = `${Math.max(3, Math.round((done / Math.max(1, total)) * 100))}%`;
      },
    });
    state.localSongs = await LocalFiles.allMeta();
    rebuildLibrary();
    updateLibrarySummary();
    if (state.view === "library") renderLibrary();
    if (state.view === "playlists") renderPlaylists();
    else if (state.view === "search") renderResults();
    const added = result.added.length;
    const updated = result.updated.length;
    const removedCount = result.removed || 0;
    const failed = result.failed || 0;
    const skipped = result.skipped || 0;
    if (result.cancelled) {
      toast(
        "已取消",
        `已处理 ${added + updated} 首${added ? `（新增 ${added}）` : ""}${updated ? `（更新 ${updated}）` : ""}，其余未处理。`,
        "info",
        3200
      );
    } else if (effectiveRescan) {
      const changes = added + updated + removedCount;
      toast(
        changes ? "重新扫描完成" : "文件夹没有变化",
        `新增 ${added} 首 · 更新 ${updated} 首 · 移除失效 ${removedCount} 首 · 未变/重复 ${skipped} 首${failed ? ` · 失败 ${failed} 首` : ""}`,
        changes ? "success" : "info",
        3800
      );
    } else {
      toast(
        added ? "文件夹已导入" : failed ? "部分文件读取失败" : "没有新歌曲",
        added
          ? `新增 ${added} 首${skipped ? ` · 跳过重复 ${skipped} 首` : ""}${failed ? ` · 失败 ${failed} 首` : ""}`
          : failed
            ? `${failed} 首读取失败，其余歌曲${result.total > failed ? "已在曲库里或无法识别" : "未能读取"}，展开明细看看。`
            : result.total
              ? "这些歌曲已经在曲库里了。"
              : "这个文件夹里没有支持格式的音频文件。",
        added ? "success" : failed ? "error" : "info",
        3600
      );
    }
    if (!alive()) return;
    bar.style.width = "100%";
    if (result.cancelled) {
      line.textContent = "已取消导入";
      detail.textContent = `已新增 ${added} 首 · 更新 ${updated} 首 · 跳过 ${skipped} 首；已处理的歌曲保留在曲库里。`;
    } else if (effectiveRescan) {
      line.textContent = "重新扫描完成";
      detail.textContent = `新增 ${added} 首 · 更新 ${updated} 首 · 移除失效 ${removedCount} 首 · 未变/重复 ${skipped} 首${failed ? ` · 失败 ${failed} 首` : ""}`;
    } else {
      line.textContent = added ? `已导入 ${added} 首` : "没有新增歌曲";
      detail.textContent = `扫描音频 ${result.total} 首 · 跳过重复 ${skipped} 首${updated ? ` · 更新 ${updated} 首` : ""}${failed ? ` · 失败 ${failed} 首` : ""}`;
    }
    body.append(
      el("p", {
        class: "fine import-note",
        text: "歌曲副本、封面和歌词已存入音乐坞的本地索引，原文件夹以后移动也不影响播放；移除索引不会删除原文件。",
      })
    );
    if (result.failedItems?.length) {
      body.append(
        el(
          "details",
          { class: "import-fail" },
          el("summary", { text: `${failed} 首读取失败（点开看明细）` }),
          el("ul", {}, ...result.failedItems.map((entry) => el("li", { text: `${entry.name} — ${entry.reason}` })))
        )
      );
    }
    $("#modalFoot").replaceChildren(
      el("button", { class: "btn btn-ghost", type: "button", onclick: closeModal }, "完成"),
      el(
        "button",
        {
          class: "btn btn-primary",
          type: "button",
          onclick: () => {
            closeModal();
            switchView("library");
          },
        },
        "去曲库查看"
      )
    );
  } catch (error) {
    if (alive()) {
      line.textContent = "导入失败";
      detail.textContent = error.message || "无法写入本地索引";
      $("#modalFoot")?.replaceChildren(el("button", { class: "btn btn-ghost", type: "button", onclick: closeModal }, "关闭"));
    }
    toast("导入失败", error.message || "无法读取文件夹", "error");
  } finally {
    state.localImporting = false;
  }
}

/* ---------- 拖拽导入 ---------- */

function patchDropRelPath(file, relPath) {
  if (!file || !relPath) return file;
  try {
    Object.defineProperty(file, "webkitRelativePath", { value: relPath, configurable: true });
  } catch { /* 个别环境只读，退化为文件名 */ }
  return file;
}

async function readAllDirectoryEntries(directoryEntry) {
  const reader = directoryEntry.createReader();
  const all = [];
  while (true) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) break;
    all.push(...batch);
  }
  return all;
}

async function collectDroppedFiles(dataTransfer) {
  const items = [...(dataTransfer?.items || [])].filter((item) => item.kind === "file");
  const direct = [...(dataTransfer?.files || [])];
  if (!items.length || typeof items[0].webkitGetAsEntry !== "function") {
    return direct.map((file) => patchDropRelPath(file, file.webkitRelativePath || file.name));
  }
  const roots = [];
  for (const item of items) {
    let entry = null;
    try { entry = item.webkitGetAsEntry(); } catch { entry = null; }
    if (entry) roots.push(entry);
    else {
      const file = item.getAsFile();
      if (file) roots.push({ isFile: true, name: file.name, __file: file });
    }
  }
  const files = [];
  const walk = async (entry, relPath) => {
    if (!entry) return;
    if (entry.isFile) {
      let file = null;
      try {
        file = entry.__file || await new Promise((resolve, reject) => entry.file(resolve, reject));
      } catch {
        return;
      }
      files.push(patchDropRelPath(file, relPath));
      return;
    }
    if (entry.isDirectory) {
      if (/^(\.|@eaDir|System Volume Information|\$RECYCLE\.BIN)/i.test(entry.name || "")) return;
      let children = [];
      try { children = await readAllDirectoryEntries(entry); } catch { return; }
      for (const child of children) await walk(child, `${relPath}/${child.name}`);
    }
  };
  for (const entry of roots) await walk(entry, entry.name || "拖入的文件");
  return files;
}

async function handleDroppedDataTransfer(dataTransfer) {
  if (state.localImporting) {
    toast("正在导入", "请等当前文件夹处理完。", "info", 2200);
    return;
  }
  let files = [];
  try {
    files = await collectDroppedFiles(dataTransfer);
  } catch {
    files = [...(dataTransfer?.files || [])];
  }
  if (!files.some((file) => LocalFiles.AUDIO_RE.test(file.name))) {
    toast("没有可导入的音频", "请拖入音乐文件夹，或 MP3 / FLAC / M4A / WAV 等音频文件。", "info", 3000);
    return;
  }
  await importFolderFiles(files);
}
window.handleDroppedFiles = handleDroppedDataTransfer;

/* 桌面端原生拖入只注册了音频文件（文件夹由原生过滤）；这里把它们读成 Blob 再走导入。 */
window.handleNativeDroppedEntries = async (entries) => {
  const list = [...(entries || [])].filter((entry) => entry && entry.url && entry.name);
  if (!list.length) return;
  const files = [];
  for (const entry of list) {
    try {
      const response = await fetch(entry.url);
      if (!response.ok) continue;
      const blob = await response.blob();
      let file;
      try {
        file = new File([blob], entry.name, { type: blob.type || "application/octet-stream", lastModified: 0 });
      } catch {
        file = blob;
        try { Object.defineProperty(file, "name", { value: entry.name }); } catch { /* 忽略 */ }
      }
      files.push(patchDropRelPath(file, entry.name));
      if (entry.lrcUrl) {
        try {
          const lrcResponse = await fetch(entry.lrcUrl);
          if (lrcResponse.ok) {
            const lrcName = entry.name.replace(/\.[^.]+$/, "") + ".lrc";
            const lrcFile = new File([await lrcResponse.text()], lrcName, { type: "text/plain", lastModified: 0 });
            files.push(patchDropRelPath(lrcFile, lrcName));
          }
        } catch { /* 歌词缺失不阻塞音频导入 */ }
      }
    } catch { /* 单文件读取失败跳过 */ }
  }
  if (!files.some((file) => LocalFiles.AUDIO_RE.test(file.name))) {
    toast("没有可导入的音频", "拖入的文件可能已被移动或删除。", "info");
    return;
  }
  await importFolderFiles(files);
};

function bindDropVisuals() {
  const veil = $("#dropVeil");
  if (!veil) return;
  let depth = 0;
  const hasFiles = (event) => Boolean(event.dataTransfer && [...(event.dataTransfer.types || [])].includes("Files"));
  window.addEventListener("dragenter", (event) => {
    if (!hasFiles(event)) return;
    depth += 1;
    veil.hidden = false;
  });
  window.addEventListener("dragover", (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  window.addEventListener("dragleave", (event) => {
    if (!hasFiles(event) && !event.relatedTarget) return;
    depth = Math.max(0, depth - 1);
    if (!depth) veil.hidden = true;
  });
  window.addEventListener("drop", () => {
    depth = 0;
    veil.hidden = true;
  });
  window.addEventListener("dragend", () => {
    depth = 0;
    veil.hidden = true;
  });
}

/* ---------- 本地曲库：桌面版引用导入（只建索引，不复制音频） ---------- */

function syncLocalModeUI() {
  if (!LocalFiles.isReference()) return;
  const importBtn = $("#importFolderBtn");
  if (importBtn) {
    importBtn.replaceChildren(icon("folder"), "添加文件夹");
    importBtn.title = "选择音乐文件夹：只建立索引引用，不复制音频文件；同名 .lrc、内嵌封面与歌词会一并解析";
  }
  const manage = $("#localManageBtn");
  if (manage) {
    manage.textContent = "文件夹来源";
    manage.title = "管理已引用的音乐文件夹：打开、重新扫描、移除索引";
  }
  const folderBtn = $("#libraryFolderBtn");
  if (folderBtn) {
    folderBtn.replaceChildren(icon("folder"), "下载目录");
    folderBtn.title = "打开下载歌曲的保存目录（本地引用的歌曲保留在原文件夹，不在这里）";
  }
}

function triggerImportFolder() {
  if (LocalFiles.isReference()) {
    window.musicDock.pickFolder()
      .then((path) => { if (path) importRootFolder(path); })
      .catch((error) => toast("无法选择文件夹", error?.message || "请稍后再试", "error"));
    return;
  }
  state.rescanTarget = null;
  $("#folderInput").click();
}

window.addNativeFolder = (path) => {
  if (path) importRootFolder(path);
};

/* 引用导入：调用后端扫描并建索引；rescanning=true 时不弹进度弹窗（来源管理里用按钮状态提示）。 */
async function importRootFolder(path, { rescanning = false } = {}) {
  if (state.localImporting) {
    toast("正在处理", "请等当前文件夹扫描完。", "info", 2200);
    return null;
  }
  state.localImporting = true;
  const modal = !rescanning;
  let line = null;
  let detail = null;
  let bar = null;
  let body = null;
  const timer = setInterval(() => {
    if (detail?.isConnected) {
      detail.textContent = `正在读取标签、封面与歌词${".".repeat((Math.floor(Date.now() / 400) % 3) + 1)}`;
    }
  }, 400);
  if (modal) {
    bar = el("span");
    line = el("p", { class: "import-line", text: "正在扫描文件夹…" });
    detail = el("p", { class: "import-detail", text: "正在读取标签、封面与歌词" });
    body = el(
      "div",
      { class: "import-box" },
      el("p", { class: "import-folder", text: path }),
      line,
      el("div", { class: "import-bar is-busy" }, bar),
      detail
    );
    openModal({ title: "添加音乐文件夹", body, footer: [el("span", { class: "fine", text: "正在扫描，请稍候…" })] });
  }
  try {
    const result = await LocalFiles.importRoot(path);
    state.localSongs = await LocalFiles.allMeta();
    rebuildLibrary();
    updateLibrarySummary();
    if (state.view === "library") renderLibrary();
    if (state.view === "playlists") renderPlaylists();
    else if (state.view === "search") renderResults();
    const added = result.added || 0;
    const updated = result.updated || 0;
    const removed = result.removed || 0;
    const skipped = result.skipped || 0;
    const failed = result.failed || 0;
    const existed = Boolean(result.existed) || rescanning;
    const changed = added + updated + removed;
    const title = existed
      ? changed ? "文件夹已更新" : "文件夹没有变化"
      : added ? "文件夹已添加" : failed ? "部分文件读取失败" : "没有找到音频";
    const summary = `新增 ${added} 首 · 更新 ${updated} 首 · 移除失效 ${removed} 首 · 未变 ${skipped} 首${failed ? ` · 失败 ${failed} 首` : ""}`;
    toast(
      title,
      `${result.folder || path} · ${summary}`,
      changed ? "success" : failed ? "error" : "info",
      3600
    );
    if (modal && body?.isConnected) {
      bar.style.width = "100%";
      body.querySelector(".import-bar")?.classList.remove("is-busy");
      line.textContent = title;
      detail.textContent = `扫描音频 ${result.total || 0} 首 · 新增 ${added} 首${updated ? ` · 更新 ${updated} 首` : ""}${removed ? ` · 移除失效 ${removed} 首` : ""} · 未变 ${skipped} 首${failed ? ` · 失败 ${failed} 首` : ""}`;
      body.append(
        el("p", {
          class: "fine import-note",
          text: "只建立索引引用：音频留在原文件夹，不复制副本、不额外占用磁盘空间；歌名、歌词、封面等索引保存在音乐坞的索引库里。移动或删除原文件后，在「文件夹来源」里点「重新扫描」即可同步。",
        })
      );
      if (result.failedItems?.length) {
        body.append(
          el(
            "details",
            { class: "import-fail" },
            el("summary", { text: `${failed} 首读取失败（点开看明细）` }),
            el("ul", {}, ...result.failedItems.map((entry) => el("li", { text: `${entry.name} — ${entry.reason}` })))
          )
        );
      }
      $("#modalFoot").replaceChildren(
        el("button", { class: "btn btn-ghost", type: "button", onclick: closeModal }, "完成"),
        el("button", {
          class: "btn btn-primary",
          type: "button",
          onclick: () => { closeModal(); switchView("library"); },
        }, "去曲库查看")
      );
    }
    return result;
  } catch (error) {
    if (modal && body?.isConnected) {
      line.textContent = "添加失败";
      detail.textContent = error?.message || "无法扫描文件夹";
      $("#modalFoot")?.replaceChildren(el("button", { class: "btn btn-ghost", type: "button", onclick: closeModal }, "关闭"));
    }
    toast(rescanning ? "扫描失败" : "添加失败", error?.message || "无法扫描文件夹", "error");
    return null;
  } finally {
    clearInterval(timer);
    state.localImporting = false;
  }
}

/* ---------- 旧版副本（IndexedDB 复制的音频）提示与清理 ---------- */

async function refreshLegacyNotice() {
  if (!LocalFiles.isReference()) {
    state.legacyRef = null;
    renderLegacyBar();
    return;
  }
  try {
    state.legacyRef = await LocalFiles.legacySummary();
  } catch {
    state.legacyRef = null;
  }
  renderLegacyBar();
}

function renderLegacyBar() {
  const bar = $("#legacyBar");
  if (!bar) return;
  const info = state.legacyRef;
  const show = LocalFiles.isReference() && info && info.count > 0;
  bar.hidden = !show;
  if (!show) return;
  const detail = $("#legacyDetail");
  if (detail) {
    detail.textContent = `旧版导入把 ${info.count} 首音频复制进了系统盘的浏览器存储（约 ${fmtBytes(info.size || 0)}，资源管理器里看不到）。新版只引用原文件；选一次原来的音乐文件夹即可关联并删除副本、释放空间。`;
  }
  const migrate = $("#legacyMigrateBtn");
  if (migrate && !state.legacyBusy) {
    migrate.disabled = false;
    migrate.textContent = "选原文件夹并清理";
  }
}

function buildLegacyBox() {
  const info = state.legacyRef;
  if (!info || !info.count) return null;
  return el(
    "div",
    { class: "legacy-box" },
    el(
      "div",
      { class: "legacy-text" },
      el("strong", { text: "旧版导入的音频副本还占着系统盘" }),
      el("span", { text: `旧版把 ${info.count} 首歌曲复制进了浏览器存储（约 ${fmtBytes(info.size || 0)}）。新版只引用原文件；选一次原来的音乐文件夹即可关联并删除副本释放空间。` })
    ),
    el(
      "div",
      { class: "legacy-actions" },
      el("button", { class: "btn btn-primary", type: "button", onclick: legacyMigrate }, "选原文件夹并清理"),
      el("button", { class: "text-btn danger-text", type: "button", onclick: legacyDropAll }, "直接删除旧副本")
    )
  );
}

async function legacyMigrate() {
  if (state.legacyBusy || state.localImporting) return;
  let path = "";
  try {
    path = await window.musicDock.pickFolder();
  } catch (error) {
    toast("无法选择文件夹", error?.message || "请稍后再试", "error");
    return;
  }
  if (!path) return;
  state.legacyBusy = true;
  const btn = $("#legacyMigrateBtn");
  if (btn) { btn.disabled = true; btn.textContent = "正在扫描并关联…"; }
  try {
    await importRootFolder(path, { rescanning: true });
    state.localSongs = await LocalFiles.allMeta();
    const cleaned = await LocalFiles.legacyMatchClean(state.localSongs);
    state.legacyRef = await LocalFiles.legacySummary();
    rebuildLibrary();
    updateLibrarySummary();
    if (state.view === "library") renderLibrary();
    if (state.view === "playlists") renderPlaylists();
    if (cleaned.matched) {
      const rest = cleaned.remaining ? `；还有 ${cleaned.remaining} 首没匹配上，可以再选包含它们的文件夹` : "；原文件仍在原文件夹里，不受影响";
      toast("旧副本已清理", `已关联 ${cleaned.matched} 首原文件并删除旧副本，释放约 ${fmtBytes(cleaned.freed || 0)}${rest}。`, "success", 5200);
    } else {
      toast(
        "没有匹配到旧副本",
        `已扫描所选文件夹，但和旧副本（${state.legacyRef?.count || 0} 首）对不上。换原来的音乐文件夹再试，或点「直接删除旧副本」。`,
        "info",
        5200
      );
    }
  } catch (error) {
    toast("清理失败", error?.message || "请稍后再试", "error");
  } finally {
    state.legacyBusy = false;
    renderLegacyBar();
    if (state.refManagerOpen) openReferenceManager();
  }
}

async function legacyDropAll() {
  if (state.legacyBusy || state.localImporting) return;
  let info = state.legacyRef;
  if (!info?.count) {
    try { info = await LocalFiles.legacySummary(); } catch { info = null; }
    state.legacyRef = info;
  }
  if (!info?.count) { renderLegacyBar(); return; }
  const keepManager = state.refManagerOpen;
  const ok = await confirmDialog(
    "直接删除旧副本？",
    `会永久删除旧版导入复制到系统盘的 ${info.count} 首音频副本（约 ${fmtBytes(info.size || 0)}）。这些是旧方案复制出来的副本，原文件夹里的音乐不会受影响；删除后无法从旧副本恢复，需要时请重新「添加文件夹」建立引用。`,
    "删除旧副本"
  );
  if (!ok) {
    if (keepManager) openReferenceManager();
    return;
  }
  state.legacyBusy = true;
  try {
    const res = await LocalFiles.legacyClearAll();
    state.legacyRef = await LocalFiles.legacySummary();
    renderLegacyBar();
    toast("旧副本已删除", `已释放约 ${fmtBytes(res.freed || 0)}（${res.cleared || 0} 首）`, "success", 4200);
  } catch (error) {
    toast("删除失败", error?.message || "请稍后再试", "error");
  } finally {
    state.legacyBusy = false;
    if (keepManager) openReferenceManager();
  }
}

/* ---------- 文件夹来源管理（桌面版引用模式） ---------- */

async function openReferenceManager() {
  if (state.legacyRef == null) {
    try { state.legacyRef = await LocalFiles.legacySummary(); } catch { state.legacyRef = null; }
  }
  const tracks = state.localSongs || [];
  const roots = LocalFiles.roots();
  const totalSize = tracks.reduce((sum, item) => sum + (Number(item.size) || 0), 0);
  const body = el("div", { class: "local-manage" });
  body.append(
    el("p", {
      class: "fine",
      text: `已引用 ${roots.length} 个文件夹 · ${tracks.length} 首 · ${fmtBytes(totalSize)}。音频文件留在原文件夹，音乐坞只保存路径与标签索引，不复制副本、不额外占用磁盘空间。`,
    })
  );
  body.append(
    el("p", {
      class: "fine",
      text: "播放和改标签直接读写原文件（保存标签会写回原文件，并写一份同名 .lrc）。移动或删除原文件后，歌曲会标记「文件已不在」，点「重新扫描」即可同步。",
    })
  );
  const legacyBox = buildLegacyBox();
  if (legacyBox) body.append(legacyBox);
  if (!roots.length) body.append(el("p", { class: "queue-empty", text: "还没有引用音乐文件夹。" }));
  const list = el("div", { class: "pl-pick-list" });
  const sorted = [...roots].sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), "zh"));
  for (const root of sorted) {
    const own = tracks.filter((item) => item.root === root.path);
    const count = own.length || Number(root.count) || 0;
    const size =
      own.reduce((sum, item) => sum + (Number(item.size) || 0), 0) || Number(root.size) || 0;
    const missing = own.filter((item) => item.exists === false).length;
    const cover = (own.find((item) => item.exists !== false && item.cover_url) || own[0] || {}).cover_url || "";
    const openBtn = el(
      "button",
      {
        class: "btn btn-ghost",
        type: "button",
        title: "在资源管理器中打开这个文件夹",
        onclick: async () => {
          try { await LocalFiles.openRoot(root.path); }
          catch (error) { toast("无法打开文件夹", error?.message || "文件夹可能已被移动", "error"); }
        },
      },
      "打开"
    );
    const rescanBtn = el(
      "button",
      {
        class: "btn btn-ghost",
        type: "button",
        title: "重新扫描这个文件夹：新增入库、更新改动、清理失效项",
        onclick: async (event) => {
          const btn = event.currentTarget;
          if (btn.disabled) return;
          btn.disabled = true;
          btn.textContent = "扫描中…";
          const res = await importRootFolder(root.path, { rescanning: true });
          if (state.refManagerOpen) openReferenceManager();
          else if (!res && btn.isConnected) {
            btn.disabled = false;
            btn.textContent = "重新扫描";
          }
        },
      },
      "重新扫描"
    );
    const removeBtn = el(
      "button",
      {
        class: "btn btn-ghost",
        type: "button",
        onclick: async () => {
          const ok = await confirmDialog(
            "移除这个文件夹的索引？",
            `将从曲库移除「${root.name}」下的 ${count} 首索引记录，原文件夹里的音频不会被删除。`,
            "移除"
          );
          if (!ok) {
            if (state.refManagerOpen) openReferenceManager();
            return;
          }
          try {
            if (state.playing && state.playing.kind === "localfile" && own.some((item) => item.id === state.playing.id)) closePlayer();
            await LocalFiles.removeRoot(root.path);
            state.localSongs = await LocalFiles.allMeta();
            rebuildLibrary();
            updateLibrarySummary();
            if (state.view === "library") renderLibrary();
            if (state.view === "playlists") renderPlaylists();
            toast("已移除索引", `${root.name} · ${count} 首（原文件未受影响）`, "success");
          } catch (error) {
            toast("移除失败", error?.message || "请稍后再试", "error");
          }
          if (state.refManagerOpen) openReferenceManager();
        },
      },
      "移除"
    );
    list.append(
      el(
        "div",
        { class: "local-folder-row ref-row" },
        coverNode({ cover_url: cover }, "cover"),
        el(
          "div",
          { class: "pl-pick-text ref-text" },
          el("strong", { text: root.name || root.path, title: root.path }),
          el("small", { text: `${count} 首 · ${fmtBytes(size)}${missing ? ` · ${missing} 首文件已不在` : ""}` }),
          el("small", { class: "ref-root-path", text: root.path, title: root.path })
        ),
        el("div", { class: "local-folder-actions" }, openBtn, rescanBtn, removeBtn)
      )
    );
  }
  body.append(list);
  const cache = await LocalFiles.cacheInfo().catch(() => null);
  if (cache && Number(cache.files) > 0) {
    const clearBtn = el(
      "button",
      {
        class: "btn btn-ghost",
        type: "button",
        title: "清理 APE 等格式的播放缓存，原文件夹里的音频不会受影响",
        onclick: async (event) => {
          const btn = event.currentTarget;
          if (btn.disabled) return;
          btn.disabled = true;
          btn.textContent = "清理中…";
          try {
            const res = await LocalFiles.clearCache();
            toast("播放缓存已清理", `释放 ${fmtBytes(res?.freed || 0)}，原文件未受影响`, "success");
          } catch (error) {
            toast("清理失败", error?.message || "请稍后再试", "error");
          }
          if (state.refManagerOpen) openReferenceManager();
          else if (btn.isConnected) {
            btn.disabled = false;
            btn.textContent = "清理";
          }
        },
      },
      "清理"
    );
    body.append(
      el(
        "div",
        { class: "local-folder-row ref-row ref-cache-row" },
        el(
          "div",
          { class: "ref-text" },
          el("strong", { text: "播放缓存" }),
          el("small", {
            text: `APE 等浏览器不能直接解码的格式，首次播放会转成 FLAC 缓存：${cache.files} 个文件 · ${fmtBytes(cache.bytes)}。移除索引时会自动清理。`,
          })
        ),
        el("div", { class: "local-folder-actions" }, clearBtn)
      )
    );
  } else if (cache) {
    body.append(
      el("p", {
        class: "fine",
        text: "APE / WMA / ALAC / AIFF 等格式首次播放时会解码为 FLAC 播放缓存，之后直接秒播（当前暂无缓存）。",
      })
    );
  }
  openModal({
    title: "文件夹来源",
    body,
    footer: [el("button", { class: "btn btn-primary", type: "button", onclick: closeModal }, "完成")],
    onClose: () => { state.refManagerOpen = false; },
  });
  state.refManagerOpen = true;
}

async function openLocalManager() {
  if (LocalFiles.isReference()) return openReferenceManager();
  const groups = new Map();
  for (const item of state.localSongs) {
    const folder = item.folder || "本地文件夹";
    const group = groups.get(folder) || { name: folder, count: 0, size: 0, cover: "", ids: [], rescanable: false };
    group.count += 1;
    group.size += Number(item.size) || 0;
    if (!group.cover && item.cover) group.cover = item.cover;
    if (String(item.relPath || "").includes("/")) group.rescanable = true;
    group.ids.push(item.id);
    groups.set(folder, group);
  }
  let estimate = null;
  try { estimate = await LocalFiles.storageEstimate(); } catch { /* 忽略 */ }
  const body = el("div", { class: "local-manage" });
  body.append(
    el("p", {
      class: "fine",
      text: `已索引 ${state.localSongs.length} 首本地文件夹歌曲。移除索引不会删除原文件夹里的音频。`,
    })
  );
  if (state.localSongs.length) {
    body.append(
      el("p", {
        class: "fine",
        text: "文件有新增或改动时，点对应文件夹的「重新扫描」再选一次同名文件夹，即可同步新增、更新和失效项。",
      })
    );
  }
  if (estimate?.usage) {
    body.append(
      el("p", {
        class: "fine",
        text: `本地索引占用约 ${fmtBytes(estimate.usage)}${estimate.quota ? `（浏览器存储上限约 ${fmtBytes(estimate.quota)}）` : ""}`,
      })
    );
  }
  if (!groups.size) {
    body.append(el("p", { class: "queue-empty", text: "还没有导入文件夹。" }));
  }
  const list = el("div", { class: "pl-pick-list" });
  for (const group of [...groups.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const rescan = group.rescanable
      ? el(
          "button",
          {
            class: "btn btn-ghost",
            type: "button",
            title: "重新选择这个文件夹：新增入库、更新改动、清理失效项",
            onclick: () => {
              state.rescanTarget = group.name;
              closeModal();
              $("#folderInput").click();
            },
          },
          "重新扫描"
        )
      : null;
    const remove = el(
      "button",
      {
        class: "btn btn-ghost", type: "button",
        onclick: async () => {
          const ok = await confirmDialog(
            "移除这个文件夹的索引？",
            `将从曲库移除「${group.name}」下的 ${group.count} 首歌，原始音频文件不会受影响。`,
            "移除"
          );
          if (!ok) { openLocalManager(); return; }
          try {
            if (state.playing && state.playing.kind === "localfile" && group.ids.includes(state.playing.id)) closePlayer();
            await LocalFiles.remove(group.ids);
            const drop = new Set(group.ids);
            state.localSongs = state.localSongs.filter((entry) => !drop.has(entry.id));
            rebuildLibrary();
            updateLibrarySummary();
            if (state.view === "library") renderLibrary();
            if (state.view === "playlists") renderPlaylists();
            toast("已移除索引", `${group.name} · ${group.count} 首`, "success");
          } catch (error) {
            toast("移除失败", error.message, "error");
          }
          openLocalManager();
        },
      },
      "移除"
    );
    list.append(
      el(
        "div",
        { class: "local-folder-row" },
        coverNode({ cover_url: group.cover }, "cover"),
        el(
          "div",
          { class: "pl-pick-text" },
          el("strong", { text: group.name, title: group.name }),
          el("small", { text: `${group.count} 首 · ${fmtBytes(group.size)}` })
        ),
        el("div", { class: "local-folder-actions" }, rescan, remove)
      )
    );
  }
  body.append(list);
  openModal({
    title: "管理导入的文件夹",
    body,
    footer: [
      el(
        "button",
        { class: "btn btn-primary", type: "button", onclick: () => { closeModal(); switchView("library"); } },
        "完成"
      ),
    ],
  });
}

/* ---------- 歌词（顶部单行，可拖动） ---------- */

function clampLyricsPosition() {
  const node = $("#lyricsFloat");
  if (node.hidden || !node.style.left) return;
  const left = Math.min(
    Math.max(0, parseFloat(node.style.left) || 0),
    Math.max(0, window.innerWidth - node.offsetWidth)
  );
  const top = Math.min(
    Math.max(0, parseFloat(node.style.top) || 0),
    Math.max(0, window.innerHeight - node.offsetHeight)
  );
  node.style.left = `${left}px`;
  node.style.top = `${top}px`;
}

function initLyricsDrag() {
  const node = $("#lyricsFloat");
  try {
    const saved = JSON.parse(localStorage.getItem(LYRICS_POS_KEY) || "null");
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
      node.style.transform = "none";
      node.style.left = `${saved.left}px`;
      node.style.top = `${saved.top}px`;
      clampLyricsPosition();
    }
  } catch {
    /* 位置记录坏了就用默认的顶部居中 */
  }

  let dragging = false;
  let startX = 0;
  let startY = 0;
  let originLeft = 0;
  let originTop = 0;

  node.addEventListener("pointerdown", (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    const rect = node.getBoundingClientRect();
    dragging = true;
    node.classList.add("is-dragging");
    node.style.transform = "none";
    node.style.left = `${rect.left}px`;
    node.style.top = `${rect.top}px`;
    originLeft = rect.left;
    originTop = rect.top;
    startX = event.clientX;
    startY = event.clientY;
    try {
      node.setPointerCapture(event.pointerId);
    } catch {
      /* 某些浏览器拿不到指针捕获，不影响拖动 */
    }
    event.preventDefault();
  });

  node.addEventListener("pointermove", (event) => {
    if (!dragging) return;
    const left = Math.min(
      Math.max(0, originLeft + event.clientX - startX),
      Math.max(0, window.innerWidth - node.offsetWidth)
    );
    const top = Math.min(
      Math.max(0, originTop + event.clientY - startY),
      Math.max(0, window.innerHeight - node.offsetHeight)
    );
    node.style.left = `${left}px`;
    node.style.top = `${top}px`;
  });

  const finish = (event) => {
    if (!dragging) return;
    dragging = false;
    node.classList.remove("is-dragging");
    try {
      node.releasePointerCapture(event.pointerId);
    } catch {
      /* 指针已经释放 */
    }
    localStorage.setItem(
      LYRICS_POS_KEY,
      JSON.stringify({
        left: Math.round(parseFloat(node.style.left) || 0),
        top: Math.round(parseFloat(node.style.top) || 0),
      })
    );
  };
  node.addEventListener("pointerup", finish);
  node.addEventListener("pointercancel", finish);
  window.addEventListener("resize", clampLyricsPosition);
}

/* ---------- 设置 ---------- */

async function saveSettings(event) {
  event.preventDefault();
  try {
    const payload = await api("api/settings", {
      method: "PUT",
      body: JSON.stringify({
        save_dir: $("#saveDir").value.trim(),
        concurrency: Number($("#concurrency").value),
        mirror_enabled: $("#mirrorToggle").checked,
        quality_pref: $("#defaultQuality").value,
      }),
    });
    state.settings = { ...(state.settings || {}), ...payload };
    $("#qualitySelect").value = $("#defaultQuality").value;
    state.quality = $("#defaultQuality").value;
    localStorage.setItem("musicdock.quality", state.quality);
    toast("设置已保存", payload.restart_required ? "并发数会在重启服务后生效。" : "已立即生效。", "success");
    refreshLibraryStats();
  } catch (error) {
    toast("保存失败", error.message, "error");
  }
}

/* ---------- 歌单 ---------- */

function openPlaylistModal() {
  const form = el(
    "form",
    { class: "playlist-form" },
    el("input", {
      type: "url",
      id: "playlistUrl",
      placeholder: "粘贴网易云 / 酷我 / QQ 音乐歌单链接",
      autocomplete: "off",
      spellcheck: "false",
    }),
    el("button", { class: "btn btn-primary", type: "submit" }, "解析")
  );
  const status = el("p", { class: "fine", text: "支持 music.163.com、kuwo.cn、y.qq.com 的公开歌单。" });
  const result = el("div");
  let requestId = 0;

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const url = $("#playlistUrl").value.trim();
    if (!url) return;
    $("#modalFoot").replaceChildren();
    const current = ++requestId;
    status.textContent = "正在解析歌单…";
    result.replaceChildren();
    try {
      const payload = await api("api/playlist", {
        method: "POST",
        body: JSON.stringify({ url }),
      });
      if (current !== requestId || !form.isConnected || $("#modalLayer").hidden) return;
      status.textContent = `${payload.title} · ${payload.count} 首`;
      renderPlaylistResult(result, payload, status);
    } catch (error) {
      if (current !== requestId) return;
      status.textContent = `解析失败：${error.message}`;
    }
  });

  openModal({ title: "导入歌单", body: el("div", {}, form, status, result) });
  setTimeout(() => $("#playlistUrl")?.focus(), 50);
}

function renderPlaylistResult(container, payload, status) {
  if (!payload.tracks.length) {
    container.append(el("p", { class: "fine", text: "这个歌单没有可下载的曲目。" }));
    return;
  }
  const selected = new Set(payload.tracks.map((track) => track.uid));
  const head = el(
    "div",
    { class: "playlist-result-head" },
    el("span", { text: `${payload.count} 首` }),
    el(
      "label",
      { class: "check", style: "gap:8px;color:var(--muted)" },
      el("input", {
        type: "checkbox",
        checked: true,
        "aria-label": "全选歌单曲目",
        onchange: (event) => {
          selected.clear();
          if (event.target.checked) payload.tracks.forEach((track) => selected.add(track.uid));
          $$(".pl-check", container).forEach((input) => {
            input.checked = event.target.checked;
          });
          $("#modalDownload").textContent = `下载 ${selected.size} 首`;
        },
      }),
      "全选"
    )
  );
  const list = el("div", { class: "playlist-list" });
  for (const track of payload.tracks) {
    const checkbox = el("input", {
      type: "checkbox",
      class: "pl-check",
      checked: true,
      "aria-label": `选择 ${track.title}`,
      onchange: (event) => {
        if (event.target.checked) selected.add(track.uid);
        else selected.delete(track.uid);
        $("#modalDownload").textContent = `下载 ${selected.size} 首`;
      },
    });
    list.append(
      el(
        "div",
        { class: "playlist-item" },
        el("label", { class: "check" }, checkbox),
        el("span", { class: "pl-title", text: track.title, title: track.title }),
        el("span", { class: "pl-artist", text: track.artist_text })
      )
    );
  }

  container.replaceChildren(head, list);
  const foot = $("#modalFoot");
  foot.replaceChildren(
    el("button", { class: "btn btn-ghost", type: "button", onclick: () => {
      const tracks = payload.tracks.filter(track => selected.has(track.uid));
      if (!tracks.length) { status.textContent = "至少选一首。"; return; }
      closeModal();
      startList(tracks.map(track => ({...track, kind: "preview"})));
    } }, icon("play"), "播放所选"),
    el(
      "button",
      { class: "btn btn-primary", id: "modalDownload", type: "button" },
      `下载 ${selected.size} 首`,
      el("span", { style: "display:none" })
    )
  );
  $("#modalDownload").addEventListener("click", async () => {
    const tracks = payload.tracks.filter((track) => selected.has(track.uid));
    if (!tracks.length) {
      status.textContent = "至少选一首。";
      return;
    }
    await enqueueTracks(tracks);
    closeModal();
  });
}

/* ---------- 通用弹窗 ---------- */

function openModal({ title, body, footer = null, onClose = null }) {
  $("#modalTitle").textContent = title;
  $("#modalBody").replaceChildren(body);
  const foot = $("#modalFoot");
  foot.replaceChildren();
  if (footer) foot.append(...(Array.isArray(footer) ? footer : [footer]));
  $("#modalLayer").hidden = false;
  document.body.classList.add("modal-open");
  $("#modalLayer").dataset.onClose = "";
  state.modalOnClose = onClose;
}

function closeModal() {
  $("#modalLayer").hidden = true;
  document.body.classList.remove("modal-open");
  const callback = state.modalOnClose;
  state.modalOnClose = null;
  $("#modalBody").replaceChildren();
  $("#modalFoot").replaceChildren();
  if (typeof callback === "function") callback();
  if (typeof noteFullscreenActivity === "function") noteFullscreenActivity();
}

function confirmDialog(title, message, confirmLabel = "确认删除") {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      closeModal();
      resolve(value);
    };
    openModal({
      title,
      body: el("p", { style: "margin:0;color:var(--text-2);font-size:13px;line-height:1.8", text: message }),
      footer: [
        el("button", { class: "btn btn-ghost", type: "button", onclick: () => finish(false) }, "取消"),
        el("button", { class: "btn btn-danger", type: "button", onclick: () => finish(true) }, confirmLabel),
      ],
      onClose: () => finish(false),
    });
  });
}

/* ---------- 视图切换 ---------- */

function switchView(view) {
  if (!["now", "search", "discover", "library", "playlists", "settings"].includes(view)) view = "search";
  // 全屏沉浸模式只属于正在播放页；切到其它页面时先退出全屏。
  if (view !== "now" && typeof isFullscreenMode === "function" && isFullscreenMode()) exitFullscreenMode();
  if (view === "now" && !state.playing) startList([sampleTrack], 0, false);
  document.body.dataset.view = view;
  const previous = state.view;
  state.view = view;
  // 离开曲库页只卸载 DOM，保留曲库数据：歌单页、连续播放和恢复会话都要读取完整曲库。
  if (previous === "library" && view !== previous) {
    libraryRequest++;
    libraryWindow.clear();
    rebuildLibrary();
  }
  $$(".view").forEach((section) => {
    section.hidden = section.id !== `view-${view}`;
    if (section.hidden) section.classList.remove("view-enter");
  });
  if (view !== previous && (view === "search" || previous === "search")) renderResults();
  const activeView = $(`#view-${view}`);
  if (activeView && view !== previous) activeView.classList.add("view-enter");
  $$("button[data-view]").forEach((tab) => {
    tab.classList.toggle("is-active", tab.dataset.view === view);
  });
  if (location.hash !== `#${view}`) {
    const url = new URL(location.href);
    url.hash = view;
    history.replaceState(null, "", url);
  }
  if (view === "library") loadLibrary();
  if (view === "discover") openDiscoverView();
  if (view === "playlists") {
    renderPlaylists();
    if (!state.remoteLoaded) {
      ensureRemoteLibrary()
        .then(() => { if (state.view === "playlists") renderPlaylists(); })
        .catch(() => {});
    }
  }
  if (view === "settings") loadSettings();
  window.scrollTo(0, 0);
  updateLibrarySticky();
}

function routeFromHash() {
  const view = location.hash.replace("#", "");
  switchView(
    ["now", "search", "discover", "library", "playlists", "settings"].includes(view)
      ? view
      : location.search
        ? "search"
        : "now"
  );
}

init();
