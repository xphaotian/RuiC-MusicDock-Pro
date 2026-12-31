const sampleTrack = {
  kind: "sample", uid: "sample:tide", title: "潮汐来信", album: "听海手记",
  artist_text: "MusicDock", cover_url: "static/tide.svg", duration: 60
};
const modes = [
  { key: "order", label: "顺序播放", icon: "order", hint: "列表播完就停" },
  { key: "repeat", label: "列表循环", icon: "loop", hint: "播完从头再来" },
  { key: "one", label: "单曲循环", icon: "loop", hint: "单曲反复播放" },
  { key: "shuffle", label: "随机播放", icon: "shuffle", hint: "打乱顺序播放全部" },
];
const deck = {
  list: [], index: 0, mode: 0, followTimer: null, files: [], pendingSeek: null,
  epoch: 0, shuffleOrder: [], shufflePos: 0, localUrl: "", resumeCandidate: 0,
  resumeInfo: null, lastSavedAt: 0,
  // 当前队列是从哪里开始播的：{view:"library"} 或 {view:"playlists", playlistId}，用于点击播放条定位来源。
  origin: null,
};
const LYRICS_POS_KEY = "musicdock.lyrics.pos";
const SESSION_KEY = "musicdock.session.v1";
const PROGRESS_KEY = "musicdock.progress.v1";
const OFFSET_KEY = "musicdock.lyrics.offsets.v1";
const MODE_KEY = "musicdock.mode";

function readStore(key, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStore(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 存储被禁用时不影响播放 */ }
}

function clampMode(value) {
  const index = Number(value);
  return Number.isInteger(index) && index >= 0 && index < modes.length ? index : 0;
}

function trackKey(track) {
  if (!track) return "";
  if (track.kind === "sample") return "sample";
  if (track.kind === "library") return `lib:${track.id}`;
  if (track.kind === "localfile") return `lf:${track.id}`;
  if (track.kind === "preview") return `pv:${track.uid}`;
  if (track.kind === "file") return `file:${track.file?.name || track.title}:${track.file?.size || 0}`;
  return `uid:${track.uid || track.title || ""}`;
}

/* ---------- 曲目进度 ---------- */

function readProgress() {
  const map = readStore(PROGRESS_KEY, {});
  return map && typeof map === "object" ? map : {};
}

function savedPosition(track) {
  if (!track) return 0;
  const entry = readProgress()[trackKey(track)];
  if (!entry || !Number.isFinite(entry.position) || entry.position < 5) return 0;
  const duration = Number(track.duration) || Number(entry.duration) || 0;
  if (duration && entry.position > duration - 3) return 0;
  return entry.position;
}

function saveProgress() {
  const track = state.playing;
  if (!track || !["library", "localfile"].includes(track.kind)) return;
  const audio = $("#audio");
  const pos = audio.currentTime || 0;
  const duration = Number.isFinite(audio.duration) ? audio.duration : Number(track.duration) || 0;
  if (!pos && !duration) return;
  const map = readProgress();
  map[trackKey(track)] = { position: Math.floor(pos), duration: Math.floor(duration), updated: Date.now() };
  const keys = Object.keys(map);
  if (keys.length > 400) {
    keys.sort((a, b) => (map[b]?.updated || 0) - (map[a]?.updated || 0));
    for (const stale of keys.slice(400)) delete map[stale];
  }
  writeStore(PROGRESS_KEY, map);
}

function clearProgress(track) {
  if (!track) return;
  const map = readProgress();
  const key = trackKey(track);
  if (!(key in map)) return;
  delete map[key];
  writeStore(PROGRESS_KEY, map);
}

/* ---------- 播放会话（启动恢复） ---------- */

function serializableEntry(track) {
  if (!track) return null;
  if (track.kind === "library") return { kind: "library", id: track.id };
  if (track.kind === "localfile") return { kind: "localfile", id: track.id };
  if (track.kind === "sample") return { kind: "sample" };
  // 搜索试听与临时文件只在本会话有效，不持久化
  return null;
}

function saveSession() {
  if (!state.playing || !deck.list.length) return;
  if (deck.list.length === 1 && deck.list[0].kind === "sample") return;
  const entries = deck.list.map(serializableEntry);
  if (entries.some((entry) => !entry)) { clearSession(); return; }
  writeStore(SESSION_KEY, {
    version: 1,
    mode: deck.mode,
    index: deck.index,
    entries,
    savedAt: Date.now(),
  });
}

function clearSession() {
  try { localStorage.removeItem(SESSION_KEY); } catch { /* 忽略 */ }
}

function deckTrackOf(item) {
  if (!item) return null;
  if (item.kind === "localfile") {
    return {
      kind: "localfile", id: item.id, uid: `lf:${item.id}`,
      title: item.title || item.name || "未知歌曲",
      artist_text: item.artist_text || item.artist || "未知艺术家",
      artists: item.artists || [], album: item.album || "",
      duration: Number(item.duration) || 0,
      cover: item.cover || item.cover_url || "", cover_url: item.cover || item.cover_url || "",
      lrc: item.lrc || "", lrcTranslated: item.lrcTranslated || "", lyricSource: item.lyricSource || "",
      ext: item.ext || "", size: item.size || 0,
      quality: item.quality || (item.ext === "flac" ? "flac" : "320k"),
      src: item.src || "", exists: item.exists !== false,
    };
  }
  return { ...item, kind: "library", uid: `library:${item.id}` };
}

async function resolveSessionEntry(entry) {
  if (!entry) return null;
  if (entry.kind === "sample") return sampleTrack;
  if (entry.kind === "localfile") {
    const meta = (state.localSongs || []).find((item) => String(item.id) === String(entry.id));
    return meta ? deckTrackOf(meta) : null;
  }
  if (entry.kind === "library") {
    if (typeof ensureRemoteLibrary === "function") {
      try { await ensureRemoteLibrary(); } catch { /* 离线时用已缓存曲库 */ }
    } else if (typeof loadLibrary === "function") {
      try { await loadLibrary(); } catch { /* 忽略 */ }
    }
    const item = (state.library || []).find((song) => song.kind !== "localfile" && String(song.id) === String(entry.id));
    return item && item.exists !== false ? deckTrackOf(item) : null;
  }
  return null;
}

async function restorePlayback() {
  deck.mode = clampMode(readStore(MODE_KEY, 0));
  updateModeButton(false);
  const session = readStore(SESSION_KEY, null);
  if (!session || session.version !== 1 || !Array.isArray(session.entries) || !session.entries.length) {
    startList([sampleTrack], 0, false);
    return;
  }
  try {
    const tracks = [];
    let targetIndex = 0;
    for (let i = 0; i < session.entries.length; i += 1) {
      const track = await resolveSessionEntry(session.entries[i]);
      if (!track) continue;
      if (i <= (Number(session.index) || 0)) targetIndex = tracks.length;
      tracks.push(track);
    }
    if (!tracks.length) throw new Error("队列已失效");
    deck.mode = clampMode(session.mode);
    updateModeButton(false);
    startList(tracks, Math.min(targetIndex, tracks.length - 1), false, { fromSession: true });
  } catch {
    clearSession();
    startList([sampleTrack], 0, false);
  }
}

/* ---------- 随机顺序 ---------- */

function buildShuffleOrder(index) {
  const rest = deck.list.map((_, i) => i).filter((i) => i !== index);
  for (let i = rest.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  deck.shuffleOrder = [index, ...rest];
  deck.shufflePos = 0;
}

/* ---------- 歌词（滚动 / 偏移 / 无歌词回退） ---------- */

function showLyricMessage(text) {
  $("#lyricsText").textContent = text;
  const scroll = $("#verses");
  scroll.classList.remove("untimed", "is-empty");
  scroll.replaceChildren(
    el("div", { class: "lyric-message is-loading" }, el("span", { class: "spinner" }), el("span", { text }))
  );
  applyOffsetUI();
  pushDesktopLyrics();
}

function showLyricEmpty(track, kind = "none", options = {}) {
  const searched = Boolean(options.searched);
  const copy = {
    none: {
      title: searched ? "没有找到匹配的歌词" : "这首歌还没有歌词",
      sub: searched
        ? "已自动联网匹配，但没有找到可用歌词。本地歌曲可以把同名 .lrc 歌词放在音频旁，再重新扫描文件夹。"
        : "先静静听歌。本地文件夹里的歌曲，可以在音频旁放同名的 .lrc 歌词文件，再重新导入文件夹。",
    },
    instrumental: {
      title: "纯音乐，请静静聆听",
      sub: "这首没有同步歌词。",
    },
    error: {
      title: "歌词没有加载出来",
      sub: "可能是网络波动，点下面重新匹配，或切到别的歌再回来。",
    },
  }[kind] || { title: "这首歌还没有歌词", sub: "" };
  $("#lyricsText").textContent = copy.title;
  const scroll = $("#verses");
  scroll.classList.remove("untimed");
  scroll.classList.add("is-empty");
  state.lyrics.active = -1;
  const nodes = el(
    "div",
    { class: "lyric-empty" },
    el("span", { class: "le-icon" }, icon("note")),
    el("p", { class: "le-title", text: copy.title }),
    el("p", { class: "le-sub", text: copy.sub })
  );
  if (track?.title) {
    nodes.append(el("p", { class: "le-track", text: [track.title, track.artist_text].filter(Boolean).join(" · ") }));
  }
  if ((kind === "none" || kind === "error") && track && track.kind !== "sample") {
    nodes.append(
      el(
        "button",
        {
          class: "btn btn-ghost le-retry",
          type: "button",
          title: "重新联网匹配歌词",
          onclick: () => loadLyrics("", { force: true }),
        },
        "重新联网匹配"
      )
    );
  }
  scroll.replaceChildren(nodes);
  applyOffsetUI();
  pushDesktopLyrics();
}

function lyricOffsetMap() {
  const map = readStore(OFFSET_KEY, {});
  return map && typeof map === "object" ? map : {};
}

function offsetFor(track) {
  if (!track) return 0;
  const value = lyricOffsetMap()[trackKey(track)];
  return Number.isFinite(value) ? value : 0;
}

function applyOffsetUI() {
  const tool = $("#lyricTools");
  if (!tool) return;
  const timed = Boolean(state.lyrics.lines?.length) && state.lyrics.lines[0]?.time != null;
  tool.hidden = !timed;
  const label = $("#lyricOffset");
  if (label) {
    const off = Number(state.lyrics.offset) || 0;
    label.textContent = `${off > 0 ? "+" : ""}${off.toFixed(1)}s`;
    label.classList.toggle("is-shifted", Math.abs(off) > 0.001);
  }
}

function setLyricOffset(next) {
  const track = state.playing;
  if (!track) return;
  const value = Math.round(Math.max(-30, Math.min(30, Number(next) || 0)) * 10) / 10;
  state.lyrics.offset = value;
  const map = lyricOffsetMap();
  const key = trackKey(track);
  if (Math.abs(value) < 0.001) delete map[key];
  else map[key] = value;
  writeStore(OFFSET_KEY, map);
  applyOffsetUI();
  const audio = $("#audio");
  syncLyrics(audio.currentTime || 0, true);
  if (state.lyrics.lines[0]?.time != null) {
    clearTimeout(deck.followTimer);
    deck.followTimer = null;
    $("#lyricFollow").hidden = true;
    centerLine();
  }
}

function centerLine(animate = true) {
  const scroll = $("#verses");
  const line = scroll.querySelector(".current") || scroll.querySelector(".verse");
  if (!line || deck.followTimer || state.lyrics.lines[0]?.time == null || !scroll.clientHeight) return;
  const top = line.offsetTop - (scroll.clientHeight - line.offsetHeight) / 2;
  scroll.scrollTo({
    top: Math.max(0, top),
    behavior: animate && !matchMedia("(prefers-reduced-motion: reduce)").matches ? "smooth" : "instant",
  });
}

function followLyrics() {
  clearTimeout(deck.followTimer);
  deck.followTimer = null;
  $("#lyricFollow").hidden = true;
  centerLine();
}

function browseLyrics() {
  if (state.lyrics.lines[0]?.time == null) return;
  clearTimeout(deck.followTimer);
  $("#lyricFollow").hidden = false;
  deck.followTimer = setTimeout(followLyrics, 4000);
}

function seekTime(time) {
  const audio = $("#audio");
  const target = Math.max(0, Number(time) || 0);
  if (audio.readyState) {
    audio.currentTime = Number.isFinite(audio.duration) ? Math.min(target, audio.duration) : target;
  } else deck.pendingSeek = target;
  clearTimeout(deck.followTimer);
  deck.followTimer = null;
  $("#lyricFollow").hidden = true;
  syncLyrics(target, true);
}

function jumpToLyric(time) {
  const offset = Number(state.lyrics.offset) || 0;
  seekTime(Math.max(0, time + offset));
  followLyrics();
}

function renderLyrics(lines) {
  const scroll = $("#verses");
  const timed = lines[0]?.time != null;
  scroll.classList.remove("is-empty");
  scroll.classList.toggle("untimed", !timed);
  scroll.replaceChildren(...lines.map(({ time, text }) => {
    if (time === null) return el("p", { class: "verse", text });
    return el("button", {
      class: "verse", type: "button", text, title: `${fmtDuration(time)} · 点击跳到这句`,
      onclick: () => jumpToLyric(time),
    });
  }));
  scroll.scrollTop = 0;
  state.lyrics.active = -1;
  state.lyrics.lines = lines;
  applyOffsetUI();
  syncLyrics($("#audio").currentTime || 0, true);
  if (timed) centerLine(false);
}

async function loadLyrics(embedded = "", options = {}) {
  const force = Boolean(options?.force);
  const track = state.playing;
  if (!track) return;
  const token = ++state.lyrics.token;
  state.lyrics.lines = [];
  state.lyrics.active = -1;
  state.lyrics.offset = offsetFor(track);
  clearTimeout(deck.followTimer);
  deck.followTimer = null;
  $("#lyricFollow").hidden = true;
  showLyricMessage("正在加载歌词…");
  let searched = false;
  const instrumentalTitle = /(伴奏|纯音乐|instrumental|karaoke|off\s*vocal)/i.test(`${track.title || ""} ${track.artist_text || ""}`);
  try {
    let data;
    if (track.kind === "sample") data = { lrc: await (await fetch("static/tide.lrc")).text() };
    else if (track.kind === "localfile") {
      let lrc = track.lrc || "";
      let translated = track.lrcTranslated || "";
      if (!lrc.trim() && !instrumentalTitle && typeof matchOnlineLyrics === "function") {
        searched = true;
        showLyricMessage("正在联网匹配歌词…");
        let matched = null;
        try {
          matched = await matchOnlineLyrics(track, { force });
        } catch {
          if (token === state.lyrics.token && track === state.playing) showLyricEmpty(track, "error", { searched: true });
          return;
        }
        if (token !== state.lyrics.token || track !== state.playing) return;
        if (matched) {
          lrc = matched.lrc;
          translated = matched.translated || "";
          track.lrc = lrc;
          track.lrcTranslated = translated;
          track.lyricSource = matched.sourceName || "";
          if (!matched.fromCache) {
            toast("已自动匹配在线歌词", `${track.title} · ${matched.sourceName || "在线歌词"}`, "success", 2600);
          }
          if (typeof rememberLocalLyrics === "function") rememberLocalLyrics(track, matched);
        }
      }
      data = { lrc, translated, source: track.lyricSource || "" };
    } else if (track.kind === "file") {
      const bytes = track.lyricUrl ? new Uint8Array(await (await fetch(track.lyricUrl)).arrayBuffer())
        : track.lyricFile ? new Uint8Array(await track.lyricFile.arrayBuffer()) : null;
      let lrc = bytes ? new TextDecoder().decode(bytes) : "";
      if (lrc.includes("\uFFFD")) lrc = new TextDecoder("gb18030").decode(bytes);
      lrc = lrc || embedded || "";
      let translated = "";
      if (!lrc.trim() && !instrumentalTitle && typeof matchOnlineLyrics === "function") {
        searched = true;
        showLyricMessage("正在联网匹配歌词…");
        let matched = null;
        try {
          matched = await matchOnlineLyrics(track, { force });
        } catch {
          if (token === state.lyrics.token && track === state.playing) showLyricEmpty(track, "error", { searched: true });
          return;
        }
        if (token !== state.lyrics.token || track !== state.playing) return;
        if (matched) {
          lrc = matched.lrc;
          translated = matched.translated || "";
          track.lyricSource = matched.sourceName || "";
          if (!matched.fromCache) {
            toast("已自动匹配在线歌词", `${track.title} · ${matched.sourceName || "在线歌词"}`, "success", 2600);
          }
        }
      }
      data = { lrc, translated, source: track.lyricSource || "" };
    } else data = await api(track.kind === "library" ? `api/library/${track.id}/lyrics` :
      `api/lyrics/${encodeURIComponent(track.uid)}`);
    if (token !== state.lyrics.token || track !== state.playing) return;
    const lines = lyricRows(data);
    state.lyrics.lines = lines;
    state.lyrics.offset = offsetFor(track);
    if (!lines.length) {
      showLyricEmpty(track, instrumentalTitle ? "instrumental" : "none", { searched });
      return;
    }
    renderLyrics(lines);
  } catch {
    if (token === state.lyrics.token && track === state.playing) showLyricEmpty(track, "error", { searched });
  }
}

function syncLyrics(time, force = false) {
  const { lines, active } = state.lyrics;
  if (!lines.length) return;
  if (lines[0].time === null) {
    $("#lyricsText").textContent = lines[0].text;
    pushDesktopLyrics();
    return;
  }
  const offset = Number(state.lyrics.offset) || 0;
  const index = lineAt(lines, time - offset);
  if (!force && index === active) return;
  const rows = $("#verses").children;
  rows[active]?.classList.remove("current");
  rows[index]?.classList.add("current");
  state.lyrics.active = index;
  const text = lines[index]?.text || state.playing?.title || "";
  $("#lyricsText").textContent = text.split("\n").join(" / ");
  centerLine();
  pushDesktopLyrics();
}

function toggleLyrics() {
  const target = $("#lyricsFloat");
  target.hidden = !target.hidden;
  $("#playerLyrics").classList.toggle("is-on", !target.hidden);
  if (!target.hidden) clampLyricsPosition();
}

/* ---------- 队列与切歌 ---------- */

function playTrack(track) {
  const list = visibleResults().map(item => ({ ...item, kind: "preview" }));
  startList(list, list.findIndex(x => x.uid === track.uid));
}

let lastLibraryPlay = { key: "", at: 0 };

function playLibraryItem(item) {
  if (item.exists === false) {
    toast("原文件已不在", "文件被移动或删除了，去曲库「文件夹来源」点「重新扫描」同步，或移除索引。", "error", 4600);
    return;
  }
  const list = filteredLibrary().filter(x => x.exists !== false).map(deckTrackOf).filter(Boolean);
  const target = deckTrackOf(item);
  const key = target.uid || "";
  const now = Date.now();
  // 双击只触发一次播放：短暂忽略同一首歌的重复点击。
  if (key && lastLibraryPlay.key === key && now - lastLibraryPlay.at < 450) return;
  lastLibraryPlay = { key, at: now };
  const index = list.findIndex(track => track.uid === target.uid);
  startList(list, index < 0 ? 0 : index, true, { origin: { view: "library" } });
}

function startList(list, index = 0, autoplay = true, options = {}) {
  if (!list[index]) return toast("找不到文件", "请检查歌曲位置是否发生了变化。", "error");
  deck.list = list;
  deck.index = index;
  deck.origin = options.origin || null;
  for (const url of deck.files) URL.revokeObjectURL(url);
  deck.files = [];
  if ((modes[deck.mode] || modes[0]).key === "shuffle") buildShuffleOrder(index);
  else { deck.shuffleOrder = []; deck.shufflePos = 0; }
  loadSong(index, autoplay, options);
  if (autoplay) switchView("now");
}

function songLabel(track) {
  if (track.kind === "sample") return "随乐诗";
  if (track.kind === "preview") return sourceMeta(track.source).short + " · 试听";
  if (track.kind === "localfile") return "本地文件夹";
  if (track.kind === "file") return "本地文件";
  return track.quality === "flac" ? "本地无损" : "本地";
}

function showTitle(track) {
  $("#playerTitle").textContent = track.title;
  $("#playerArtist").textContent = [track.artist_text, track.album].filter(Boolean).join(" · ");
  const link = $(".track-link");
  if (link) {
    const playlist = deck.origin?.view === "playlists" && typeof getPlaylist === "function" ? getPlaylist(deck.origin.playlistId) : null;
    const locateLabel = playlist
      ? "点击定位到歌单里的这首歌"
      : ["library", "localfile"].includes(track.kind)
        ? "点击定位到曲库里的这首歌"
        : "查看播放页";
    link.title = [track.title, track.artist_text, track.album, locateLabel].filter(Boolean).join(" · ");
    link.setAttribute("aria-label", locateLabel);
  }
  $("#orbCover").alt = (track.album || track.title) + " 专辑封面";
  document.title = track.title + " · " + track.artist_text + " — 音乐坞";
  if (typeof updatePlayerLike === "function") updatePlayerLike();
  if ("mediaSession" in navigator) {
    try {
      const artwork = track.kind === "library" ? [{ src: `api/library/${track.id}/cover` }] : [];
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title, artist: track.artist_text || "", album: track.album || "", artwork,
      });
    } catch { /* 部分 WebView 没有 MediaMetadata 构造器 */ }
  }
}

function setArtwork(url, backup = "") {
  const orb = $("#orbCover");
  const thumb = $("#playerCover");
  // A fresh loader on each change prevents a late response replacing the new song.
  const next = new Image();
  if (setArtwork.pending) {
    setArtwork.pending.onload = setArtwork.pending.onerror = null;
    setArtwork.pending.removeAttribute("src");
  }
  setArtwork.pending = next;
  next.onload = () => {
    if (next !== setArtwork.pending) return;
    setArtwork.pending = null;
    orb.src = thumb.src = next.src;
    $("#orb").classList.toggle("has-texture", Boolean(uploadCover?.(next)));
  };
  next.onerror = () => {
    if (next !== setArtwork.pending) return;
    if (backup) setArtwork(backup);
    else if (url !== "static/sleeve.svg") setArtwork("static/sleeve.svg");
  };
  next.src = url;
}

function loadSong(index, autoplay = true, options = {}) {
  const track = deck.list[index];
  if (!track) return;
  const audio = $("#audio");
  audio.pause();
  const epoch = ++deck.epoch;
  deck.index = index;
  state.playing = track;
  if (!options.fallback) resetFallback(track, true);
  deck.pendingSeek = options.seekTo != null ? Number(options.seekTo) : null;
  deck.resumeCandidate = options.resume === false ? 0 : savedPosition(track);
  deck.resumeInfo = { track, fromSession: Boolean(options.fromSession) };
  // 随机模式：直接点歌时把当前曲目放回随机序列的正确位置
  if ((modes[deck.mode] || modes[0]).key === "shuffle") {
    if (!deck.shuffleOrder.length || deck.shuffleOrder.length !== deck.list.length) buildShuffleOrder(index);
    else if (deck.shuffleOrder[deck.shufflePos] !== index) {
      const pos = deck.shuffleOrder.indexOf(index);
      if (pos >= 0) deck.shufflePos = pos;
      else buildShuffleOrder(index);
    }
  }
  $("#player").hidden = false;
  document.body.classList.add("player-open");
  // 只保留正在播放的内嵌封面和歌词，切歌后释放旧数据，重播时按需重读。
  if (track.kind === "file" && window.musicDock) {
    window.musicDock.tags(track.file).then(tags => {
      if (deck.epoch !== epoch || track !== state.playing) return;
      const { art, lrc, ...metadata } = tags;
      Object.assign(track, metadata);
      if (art) setArtwork(art);
      showTitle(track);
      if (lrc && !track.lyricFile) loadLyrics(lrc);
    }).catch(() => {});
  }
  showTitle(track);
  const canDownload = track.kind !== "file" && track.kind !== "localfile";
  $("#playerDownload").hidden = !canDownload;
  const downloadLabel = track.kind === "library" ? "在文件夹中显示" : "下载当前歌曲";
  $("#playerDownload").title = downloadLabel;
  $("#playerDownload").setAttribute("aria-label", downloadLabel);
  if (track.kind === "library") setArtwork(`api/library/${track.id}/cover`);
  else if (track.kind === "localfile") setArtwork(track.cover || track.cover_url || "static/sleeve.svg");
  else if (track.kind === "preview" && /^https?:\/\//i.test(track.cover_url)) {
    setArtwork(`api/artwork/${encodeURIComponent(track.uid)}`, track.cover_url);
  } else setArtwork(track.kind === "sample" ? track.cover_url : "static/sleeve.svg");

  const directSrc = track.kind === "sample" ? "static/tide.mp3"
    : track.kind === "library" ? `api/library/${track.id}/stream`
    : track.kind === "preview" ? `api/preview/${encodeURIComponent(track.uid)}`
    : track.kind === "file" ? (track.src || null)
    : null;

  if (track.kind === "localfile") {
    if (deck.localUrl) { URL.revokeObjectURL(deck.localUrl); deck.localUrl = ""; }
    audio.removeAttribute("src");
    audio.load();
    updatePlayerProgress();
    if (track.src) {
      // 桌面版引用模式：直接流式读取原文件（后端返回 404 时走 onerror 提示）。
      if (track.exists === false) {
        toast("原文件已不在", "文件被移动或删除了，去曲库「文件夹来源」点「重新扫描」同步，或移除索引。", "error", 4600);
        loadLyrics();
        updatePlayerProgress();
        saveSession();
        return;
      }
      audio.src = track.src;
      audio.load();
      if (autoplay) playAudio();
    } else {
      LocalFiles.getFile(track.id).then(file => {
        if (deck.epoch !== epoch || state.playing !== track) return;
        if (!file) throw new Error("missing");
        const url = URL.createObjectURL(file);
        deck.localUrl = url;
        audio.src = url;
        audio.load();
        if (autoplay) playAudio();
      }).catch(() => {
        if (deck.epoch !== epoch || state.playing !== track) return;
        toast("无法读取本地文件", "这个索引条目可能已失效，请重新导入文件夹。", "error");
      });
    }
  } else {
    if (track.kind === "file" && !directSrc) {
      for (const url of deck.files) URL.revokeObjectURL(url);
      deck.files = [];
      const url = URL.createObjectURL(track.file);
      deck.files.push(url);
      audio.src = url;
    } else audio.src = directSrc;
    audio.load();
    if (autoplay) playAudio();
  }
  loadLyrics();
  updatePlayerProgress();
  saveSession();
  if (state.view === "search") {
    for (const row of $$("#results [data-uid]")) row.classList.toggle("is-playing", row.dataset.uid === track.uid);
  }
}

function playAudio() {
  const audio = $("#audio");
  if (!audio.getAttribute("src")) {
    toast("音频还在准备中", "稍等片刻再点播放。", "info", 1600);
    return;
  }
  audio.play().catch(error => {
    if (error.name === "AbortError" || error.name === "NotAllowedError") return;
    if (state.playing?.kind === "preview") {
      if (!audio.error) tryFallbackSource();
      return;
    }
    if (!audio.error) {
      toast("暂时无法播放", "请再点一次播放，或试试其它音源。", "error");
    }
  });
}

function togglePlayback() {
  if ($("#audio").paused) playAudio();
  else $("#audio").pause();
}

// 桌面托盘菜单（Windows 外壳）通过 evaluate_script 调用这些方法。
window.musicDockTray = {
  toggle() {
    togglePlayback();
    return $("#audio").paused ? "paused" : "playing";
  },
  next() {
    advance(1);
    return true;
  },
  prev() {
    advance(-1);
    return true;
  },
  stop() {
    const audio = $("#audio");
    audio.pause();
    seekTime(0);
    return "stopped";
  },
};

/* ---------- 睡眠定时 ---------- */

const SLEEP_PRESETS = [15, 30, 45, 60];
const sleepState = { until: 0, atTrackEnd: false, timer: 0, ticker: 0 };

function sleepActive() {
  return Boolean(sleepState.until || sleepState.atTrackEnd);
}

function formatSleepLeft(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value) => String(value).padStart(2, "0");
  return hours ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;
}

function clearSleepTimer({ silent = false } = {}) {
  const wasActive = sleepActive();
  clearTimeout(sleepState.timer);
  clearInterval(sleepState.ticker);
  sleepState.timer = 0;
  sleepState.ticker = 0;
  sleepState.until = 0;
  sleepState.atTrackEnd = false;
  updateSleepUI();
  if (wasActive && !silent) toast("已关闭睡眠定时", "", "info", 1800);
}

function pauseForSleep(reason) {
  clearTimeout(sleepState.timer);
  clearInterval(sleepState.ticker);
  sleepState.timer = 0;
  sleepState.ticker = 0;
  sleepState.until = 0;
  sleepState.atTrackEnd = false;
  updateSleepUI();
  const audio = $("#audio");
  if (!audio.paused) audio.pause();
  toast("已暂停播放", reason, "info", 3600);
}

function updateSleepUI() {
  const button = $("#sleepBtn");
  const label = $("#sleepLeft");
  if (!button || !label) return;
  button.classList.toggle("is-on", sleepActive());
  if (sleepState.atTrackEnd) {
    label.hidden = false;
    label.textContent = "本曲后停";
    return;
  }
  if (!sleepState.until) {
    label.hidden = true;
    label.textContent = "";
    return;
  }
  const remain = sleepState.until - Date.now();
  if (remain <= 0) {
    pauseForSleep("睡眠定时已到");
    return;
  }
  label.hidden = false;
  label.textContent = formatSleepLeft(remain);
}

function setSleepMinutes(minutes) {
  const value = Number(minutes);
  if (!Number.isFinite(value) || value <= 0) return;
  clearSleepTimer({ silent: true });
  sleepState.until = Date.now() + value * 60000;
  sleepState.atTrackEnd = false;
  sleepState.timer = setTimeout(() => pauseForSleep("睡眠定时已到"), value * 60000);
  sleepState.ticker = setInterval(updateSleepUI, 1000);
  updateSleepUI();
  toast("睡眠定时已开启", `${value} 分钟后自动暂停播放`, "success", 2200);
}

function setSleepAtTrackEnd() {
  if (!state.playing) {
    toast("现在没有在播放", "先开始播放，才能设置「播完当前歌曲后暂停」。", "info", 2600);
    return;
  }
  clearSleepTimer({ silent: true });
  sleepState.atTrackEnd = true;
  updateSleepUI();
  toast("睡眠定时已开启", "播完当前这首后自动暂停", "success", 2200);
}

/** 当前这首自然播完后调用；如果是「本曲后停」，吞掉本次自动切歌。 */
function consumeTrackEndSleep() {
  if (!sleepState.atTrackEnd) return false;
  clearTimeout(sleepState.timer);
  clearInterval(sleepState.ticker);
  sleepState.timer = 0;
  sleepState.ticker = 0;
  sleepState.until = 0;
  sleepState.atTrackEnd = false;
  updateSleepUI();
  $("#audio").pause();
  toast("已暂停播放", "播完当前歌曲，睡眠定时结束", "info", 3600);
  return true;
}

function openSleepModal() {
  const option = (title, hint, onclick, active = false) => {
    const button = el(
      "button",
      { type: "button", class: `sleep-option${active ? " is-on" : ""}` },
      el("strong", { text: title }),
      el("span", { text: hint })
    );
    button.addEventListener("click", () => {
      closeModal();
      onclick();
    });
    return button;
  };
  const body = el(
    "div",
    { class: "sleep-panel" },
    el("p", {
      class: "sleep-note",
      text: sleepActive() ? "当前已开启睡眠定时；到点后会自动暂停播放，不会关闭音乐坞。" : "到点后自动暂停播放，队列与播放进度都会保留。",
    }),
    el(
      "div",
      { class: "sleep-grid" },
      ...SLEEP_PRESETS.map((minutes) => option(`${minutes} 分钟`, "到点自动暂停", () => setSleepMinutes(minutes))),
      option("播完当前歌曲", "这首结束后暂停", setSleepAtTrackEnd, sleepState.atTrackEnd)
    )
  );
  const footer = [];
  if (sleepActive()) {
    footer.push(
      el(
        "button",
        {
          type: "button",
          class: "btn btn-ghost sleep-cancel",
          onclick: () => {
            closeModal();
            clearSleepTimer();
          },
        },
        "关闭睡眠定时"
      )
    );
  }
  footer.push(el("button", { type: "button", class: "btn btn-ghost", onclick: () => closeModal() }, "取消"));
  openModal({ title: "睡眠定时", body, footer });
}

/* ---------- 桌面悬浮歌词（Windows 外壳） ---------- */

const desktopLyricState = { last: "", next: "", playing: false };

function desktopLyricsButton(on) {
  const button = $("#playerDesktopLyrics");
  if (button) button.classList.toggle("is-on", Boolean(on));
}

function desktopLyricSnapshot() {
  const track = state.playing;
  const audio = $("#audio");
  const playing = Boolean(track && !audio.paused && !audio.ended);
  if (!track) return { text: "音乐坞 · 桌面歌词", next: "", playing: false };
  const { lines, active } = state.lyrics;
  const decode = (value) => typeof decodeLyricEntities === "function" ? decodeLyricEntities(String(value || "")) : String(value || "");
  const clean = (value) => decode(value).split("\n").join(" / ");
  if (!lines.length) {
    return { text: decode(track.title) || "音乐坞", next: decode(track.artist_text) || "", playing };
  }
  if (lines[0].time === null) {
    return {
      text: clean(lines[0].text) || decode(track.title) || "",
      next: decode(track.artist_text) || "",
      playing,
    };
  }
  const index = active >= 0 && active < lines.length ? active : 0;
  const line = lines[index] || lines[0];
  const upcoming = lines[index + 1];
  return {
    text: clean(line.text) || track.title || "",
    next: upcoming ? clean(upcoming.text) : "",
    playing,
  };
}

/** 把当前歌词推给桌面歌词条；force=true 时忽略去重（窗口刚显示 / 首次加载）。 */
function pushDesktopLyrics(force = false) {
  const bridge = window.musicDock;
  if (!bridge || typeof bridge.lyrics !== "function") return;
  const snapshot = desktopLyricSnapshot();
  if (
    !force &&
    snapshot.text === desktopLyricState.last &&
    snapshot.next === desktopLyricState.next &&
    snapshot.playing === desktopLyricState.playing
  ) {
    return;
  }
  desktopLyricState.last = snapshot.text;
  desktopLyricState.next = snapshot.next;
  desktopLyricState.playing = snapshot.playing;
  bridge.lyrics(snapshot.text, snapshot.next, snapshot.playing).catch(() => {});
}

  window.musicDockLyricsPush = () => pushDesktopLyrics(true);

/* 点击播放条上的歌曲信息：回到它的来源（歌单 / 曲库）并定位这一首；来源不在时退回播放页。 */
async function locateCurrentTrack() {
  const track = state.playing;
  if (!track) { switchView("now"); return; }
  if (deck.origin?.view === "playlists" && typeof locateInPlaylist === "function") {
    if (await locateInPlaylist(deck.origin.playlistId, track)) return;
  }
  if (["library", "localfile"].includes(track.kind) && typeof locateInLibrary === "function") {
    if (await locateInLibrary(track)) return;
  }
  switchView("now");
}

/* ---------- 试听失败自动换源 ---------- */

const fallbackState = { tried: new Set(), gaveUp: new Set(), busy: false, key: "" };

function fallbackKeyOf(track) {
  return `${String(track?.title || "").trim().toLowerCase()}|${String(track?.artist_text || "").trim().toLowerCase()}`;
}

function resetFallback(track, force = false) {
  const key = fallbackKeyOf(track);
  if (!force && fallbackState.key === key) return;
  fallbackState.key = key;
  fallbackState.tried = new Set(track?.uid ? [track.uid] : []);
  fallbackState.gaveUp = new Set();
  fallbackState.busy = false;
}

/** 试听流打不开时，用同名同歌手的其它音源候选顶上（只对 kind=preview 生效）。 */
async function tryFallbackSource() {
  const track = state.playing;
  if (!track || track.kind !== "preview" || fallbackState.busy) return;
  resetFallback(track);
  if (fallbackState.gaveUp.has(track.uid)) return;
  const title = String(track.title || "").trim();
  const artist = /^(未知艺术家|本地音乐|未知)$/.test(track.artist_text || "") ? "" : String(track.artist_text || "").trim();
  if (!title) return;
  const epoch = deck.epoch;
  fallbackState.busy = true;
  try {
    const keyword = [title, artist].filter(Boolean).join(" ");
    const payload = await apiWithTimeout(
      `api/search?q=${encodeURIComponent(keyword)}&sources=netease,qq,kugou,kuwo&limit=6`,
      9000
    );
    if (deck.epoch !== epoch || state.playing !== track) return;
    const target = normalizeMatch(title);
    const candidates = [];
    for (const key of ["netease", "qq", "kugou", "kuwo"]) {
      const rows = payload?.results?.[key]?.tracks;
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!row?.uid || fallbackState.tried.has(row.uid)) continue;
        if (normalizeMatch(row.title) !== target) continue;
        if (artist && row.artist_text && !lyricArtistMatches(artist, row.artist_text)) continue;
        candidates.push(row);
      }
    }
    if (!candidates.length) {
      fallbackState.gaveUp.add(track.uid);
      toast("无法播放", `「${title}」在这个音源没有公开试听，其它音源也没找到可替代的版本。`, "error", 4200);
      return;
    }
    const next = { ...candidates[0], kind: "preview" };
    fallbackState.tried.add(next.uid);
    if (Array.isArray(deck.list) && deck.list[deck.index] === track) deck.list[deck.index] = next;
    toast(
      "已自动切换音源",
      `${sourceMeta(track.source).name} 没能播放，改用${sourceMeta(next.source).name}：${next.title}`,
      "info",
      3200
    );
    loadSong(deck.index, true, { resume: false, fallback: true });
  } catch {
    fallbackState.gaveUp.add(track.uid);
    if (deck.epoch === epoch && state.playing === track) {
      toast("无法播放", "这个音源暂时没有公开试听，其它音源也没匹配上。", "error", 3800);
    }
  } finally {
    fallbackState.busy = false;
  }
}

function stopAtEnd() {
  const audio = $("#audio");
  audio.pause();
  saveSession();
  updatePlayerProgress();
  toast("队列播放结束", "列表已播完，点上一首或重新选择歌曲继续。", "info", 2400);
}

function advance(step, ended = false) {
  const count = deck.list.length;
  if (!count) return;
  const mode = modes[deck.mode] || modes[0];
  if (ended && mode.key === "one") {
    seekTime(0);
    playAudio();
    return;
  }
  if (count === 1) {
    if (ended && mode.key === "order") { stopAtEnd(); return; }
    seekTime(0);
    playAudio();
    return;
  }
  if (mode.key === "shuffle") {
    if (!deck.shuffleOrder.length || deck.shuffleOrder.length !== count) buildShuffleOrder(deck.index);
    let pos = deck.shufflePos;
    if (deck.shuffleOrder[pos] !== deck.index) pos = deck.shuffleOrder.indexOf(deck.index);
    if (pos < 0) { buildShuffleOrder(deck.index); pos = 0; }
    let nextPos = pos + step;
    if (nextPos >= count) nextPos = 0;
    if (nextPos < 0) nextPos = count - 1;
    deck.shufflePos = nextPos;
    loadSong(deck.shuffleOrder[nextPos], true, { resume: false });
    return;
  }
  if (step > 0) {
    if (ended && mode.key === "order" && deck.index === count - 1) { stopAtEnd(); return; }
    loadSong((deck.index + 1) % count, true, { resume: false });
  } else {
    loadSong((deck.index - 1 + count) % count, true, { resume: false });
  }
}

function updateModeButton(announce = false) {
  const button = $("#modeBtn");
  if (!button) return;
  const mode = modes[deck.mode] || modes[0];
  button.title = mode.label;
  button.setAttribute("aria-label", mode.label);
  button.replaceChildren(icon(mode.icon));
  if (mode.key === "one") button.append(el("sup", { text: "1" }));
  if (announce) toast(mode.label, mode.hint, "info", 1600);
}

function cycleMode() {
  deck.mode = (deck.mode + 1) % modes.length;
  writeStore(MODE_KEY, deck.mode);
  const mode = modes[deck.mode];
  if (mode.key === "shuffle" && deck.list.length) buildShuffleOrder(deck.index);
  else if (mode.key !== "shuffle") { deck.shuffleOrder = []; deck.shufflePos = 0; }
  updateModeButton(true);
  saveSession();
}

function updatePlayerProgress() {
  const audio = $("#audio"), seek = $("#playerSeek");
  const current = audio.currentTime || 0;
  const duration = Number.isFinite(audio.duration) ? audio.duration : state.playing?.duration || 0;
  const now = fmtDuration(current), total = duration ? fmtDuration(duration) : "--:--";
  if ($("#playerNow").textContent !== now) $("#playerNow").textContent = now;
  if ($("#playerTotal").textContent !== total) $("#playerTotal").textContent = total;
  seek.value = duration ? Math.round(current * 1000 / duration) : 0;
  seek.style.setProperty("--pct", seek.value / 10 + "%");
  const fullscreenBar = $("#fsProgress");
  if (fullscreenBar) fullscreenBar.style.setProperty("--p", seek.value / 10 + "%");
  seek.setAttribute("aria-valuetext", fmtDuration(current) + " / " + (duration ? fmtDuration(duration) : "--:--"));
  syncLyrics(current);
  const stamp = Date.now();
  if (!audio.paused && current > 0 && stamp - (deck.lastSavedAt || 0) > 4000) {
    deck.lastSavedAt = stamp;
    saveProgress();
  }
}

function closePlayer() {
  if (typeof isFullscreenMode === "function" && isFullscreenMode()) exitFullscreenMode();
  state.playing = null;
  ++deck.epoch;
  clearSession();
  if (deck.localUrl) { URL.revokeObjectURL(deck.localUrl); deck.localUrl = ""; }
  if (setArtwork.pending) {
    setArtwork.pending.onload = setArtwork.pending.onerror = null;
    setArtwork.pending.removeAttribute("src");
    setArtwork.pending = null;
  }
  $("#orbCover").removeAttribute("src");
  $("#playerCover").removeAttribute("src");
  $("#verses").replaceChildren();
  $("#verses").classList.remove("untimed", "is-empty");
  $("#lyricsText").textContent = "";
  uploadCover?.(null);
  state.lyrics.token++;
  state.lyrics.lines = [];
  state.lyrics.active = -1;
  state.lyrics.offset = 0;
  applyOffsetUI();
  $("#audio").pause();
  $("#audio").removeAttribute("src");
  $("#audio").load();
  $("#player").hidden = $("#lyricsFloat").hidden = true;
  $("#playerLyrics").classList.remove("is-on");
  document.body.classList.remove("player-open", "is-playing");
  document.title = "音乐坞 MusicDock";
  deck.list = [];
  deck.shuffleOrder = [];
  deck.shufflePos = 0;
  for (const url of deck.files) URL.revokeObjectURL(url);
  deck.files = [];
  resetFallback(null, true);
  pushDesktopLyrics();
  if (state.view === "now") switchView("search");
  renderResults();
}

/* ---------- 队列弹窗 ---------- */

function showPlayList() {
  if (!deck.list.length) return;
  const mode = modes[deck.mode] || modes[0];
  const body = el("div", { class: "queue-modal" });
  const saveBtn = el(
    "button",
    {
      class: "text-btn", type: "button", title: "把当前队列存成歌单",
      onclick: () => {
        const keys = deck.list.map((track) => playlistSongKey(track)).filter(Boolean);
        if (keys.length !== deck.list.length) {
          toast("这个队列里有搜索试听或临时文件", "只有曲库和本地文件夹的歌曲可以保存为歌单。", "error");
          return;
        }
        openPlaylistNameDialog({ keys });
      },
    },
    icon("plus"),
    "存为歌单"
  );
  const clearBtn = el(
    "button",
    {
      class: "text-btn danger-text", type: "button",
      onclick: () => {
        clearSession();
        closeModal();
        closePlayer();
        toast("已清空播放队列", "", "info", 1800);
      },
    },
    "清空队列"
  );
  body.append(
    el(
      "div",
      { class: "queue-summary" },
      el("span", { class: "queue-meta", text: `${deck.list.length} 首 · ${mode.label}` }),
      el("div", { class: "queue-actions" }, saveBtn, clearBtn)
    )
  );
  const list = el("div", { class: "queue-tracks" });
  deck.list.forEach((track, index) => {
    const chosen = index === deck.index;
    const extra = track.kind === "preview" ? sourceMeta(track.source).short : "";
    const main = el(
      "button",
      {
        type: "button",
        class: `queue-track${chosen ? " is-chosen" : ""}`,
        title: chosen ? "正在播放" : `播放 ${track.title}`,
        onclick: () => {
          closeModal();
          if (deck.index !== index) loadSong(index, true);
          else if ($("#audio").paused) playAudio();
          switchView("now");
        },
      },
      el("span", { class: "q-index" }, chosen ? icon("wave") : String(index + 1)),
      el(
        "span",
        { class: "q-text" },
        el("strong", { text: track.title, title: track.title }),
        el("small", { text: [track.artist_text, extra].filter(Boolean).join(" · ") })
      ),
      el("span", { class: "q-badge", text: songLabel(track) })
    );
    const remove = el(
      "button",
      {
        type: "button",
        class: "icon-btn q-remove",
        title: "移出队列",
        "aria-label": `把 ${track.title} 移出队列`,
        onclick: () => removeFromQueue(index),
      },
      icon("close")
    );
    list.append(el("div", { class: "queue-track-row" }, main, remove));
  });
  body.append(list);
  openModal({ title: "播放队列", body });
  list.querySelector(".is-chosen")?.scrollIntoView({ block: "nearest" });
}

function removeFromQueue(index) {
  if (!deck.list[index]) return;
  if (deck.list.length === 1) {
    clearSession();
    closeModal();
    closePlayer();
    toast("已移出队列", "队列已空。", "info", 1600);
    return;
  }
  const wasCurrent = index === deck.index;
  const wasPlaying = !$("#audio").paused;
  deck.list.splice(index, 1);
  if (index < deck.index) deck.index -= 1;
  if (wasCurrent) {
    const next = Math.min(deck.index, deck.list.length - 1);
    if (modes[deck.mode].key === "shuffle") buildShuffleOrder(next);
    loadSong(next, wasPlaying, { resume: false });
  } else if (modes[deck.mode].key === "shuffle") {
    buildShuffleOrder(deck.index);
  }
  saveSession();
  showPlayList();
}

/* ---------- 本地临时文件（播放文件 / 拖入 / 桌面文件对话框） ---------- */

function openFiles(files) {
  const list = [];
  const lyricFiles = new Map(files.filter(f => /\.lrc$/i.test(f.name)).map(f => [f.name.toLowerCase(), f]));
  const stem = name => name.replace(/\.[^.]+$/, "");
  for (const file of files) {
    if (!file.type.startsWith("audio/") && !/\.(mp3|m4a|wav|flac|ogg|opus|aac)$/i.test(file.name)) continue;
    const name = stem(file.name);
    const parts = name.split(" - ");
    const artist = parts.length > 1 ? parts.shift() : "本地音乐";
    list.push({ title: parts.join(" - "), artist_text: artist, uid: "file:" + list.length, file,
      album: "", kind: "file", lyricFile: lyricFiles.get(name.toLowerCase() + ".lrc") });
  }
  if (list.length) startList(list);
  else toast("请选择音频文件", "可以同时选中同名的 .lrc 歌词文件；想长期保存进曲库请用「导入文件夹」。");
}

// Windows / Linux 原生窗口由 Rust 侧打开文件对话框并注册本地文件地址。
function openNativeFiles(entries) {
  const list = [];
  for (const entry of entries || []) {
    if (!entry || !entry.name || !entry.url) continue;
    const name = entry.name.replace(/\.[^.]+$/, "");
    const parts = name.split(" - ");
    const artist = parts.length > 1 ? parts.shift() : "本地音乐";
    list.push({ title: parts.join(" - "), artist_text: artist, uid: "file:" + list.length,
      file: { name: entry.name, size: entry.size || 0 }, src: entry.url, lyricUrl: entry.lrcUrl || "",
      album: "", kind: "file", lyricFile: null });
  }
  if (list.length) startList(list);
  else toast("请选择音频文件", "可以同时选中同名的 .lrc 歌词文件。");
}
window.openNativeFiles = openNativeFiles;

/* ---------- 初始化 ---------- */

function initPlayer() {
  const audio = $("#audio");
  updateModeButton(false);
  $("#playList").onclick = showPlayList;
  $("#nextBtn").onclick = () => advance(1);
  $("#prevBtn").onclick = () => {
    if ((audio.currentTime || 0) > 3) seekTime(0);
    else advance(-1);
  };
  $("#modeBtn").onclick = cycleMode;
  $("#lyricMinus").onclick = () => setLyricOffset((Number(state.lyrics.offset) || 0) - 0.5);
  $("#lyricPlus").onclick = () => setLyricOffset((Number(state.lyrics.offset) || 0) + 0.5);
  $("#lyricReset").onclick = () => {
    if (Math.abs(Number(state.lyrics.offset) || 0) < 0.001) { applyOffsetUI(); return; }
    setLyricOffset(0);
  };
  $("#playerAdd").onclick = () => {
    const track = state.playing;
    if (!track) return;
    if (track.kind !== "library" && track.kind !== "localfile") {
      toast("这首歌暂不能加入歌单", "歌单目前支持曲库和本地文件夹里的歌曲。", "info", 2400);
      return;
    }
    openAddToPlaylist([playlistSongKey(track)]);
  };
  $("#playerLike")?.addEventListener("click", () => {
    if (typeof toggleTrackLike === "function") toggleTrackLike(state.playing);
  });
  $("#sleepBtn")?.addEventListener("click", openSleepModal);
  updateSleepUI();
  const desktopBtn = $("#playerDesktopLyrics");
  if (desktopBtn) {
    desktopBtn.addEventListener("click", async () => {
      const bridge = window.musicDock;
      if (!bridge || typeof bridge.toggleDesktopLyrics !== "function") {
        toast("桌面悬浮歌词仅桌面版支持", "浏览器里可以点右侧的「浮动歌词」（音符图标）作为替代。", "info", 3600);
        return;
      }
      desktopBtn.disabled = true;
      try {
        const result = await bridge.toggleDesktopLyrics();
        desktopLyricsButton(Boolean(result?.on));
      } catch (error) {
        toast("桌面歌词打开失败", error?.message || "请稍后再试。", "error");
      } finally {
        desktopBtn.disabled = false;
      }
    });
    window.musicDock?.onDesktopLyrics?.((detail) => desktopLyricsButton(Boolean(detail?.on)));
  }
  $("#playerDownload").onclick = async () => {
    const track = state.playing;
    if (!track) return;
    if (track.kind === "library") {
      try { await api(`api/library/${track.id}/reveal`, { method: "POST", body: "{}" }); }
      catch (error) { toast("无法定位文件", error.message, "error"); }
    } else if (track.kind === "sample") {
      el("a", { href: "static/tide.mp3", download: "MusicDock - 潮汐来信.mp3" }).click();
    } else enqueueTracks([track]);
  };
  const seek = $("#playerSeek");
  const seekTip = $("#seekTip");
  const seekWrap = seek.closest(".player-progress");
  const seekDuration = () => (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : Number(state.playing?.duration) || 0);
  const showSeekTip = (event) => {
    const duration = seekDuration();
    if (!duration || !seekWrap) {
      seekTip.hidden = true;
      return;
    }
    const rect = seek.getBoundingClientRect();
    const wrapRect = seekWrap.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / Math.max(1, rect.width)));
    seekTip.textContent = fmtDuration(ratio * duration);
    seekTip.style.left = `${rect.left - wrapRect.left + ratio * rect.width}px`;
    seekTip.hidden = false;
  };
  seek.addEventListener("pointermove", showSeekTip);
  seek.addEventListener("pointerdown", showSeekTip);
  seek.addEventListener("pointerleave", () => { seekTip.hidden = true; });
  seek.addEventListener("blur", () => { seekTip.hidden = true; });
  $("#playerSeek").oninput = event => {
    const duration = Number.isFinite(audio.duration) ? audio.duration : state.playing?.duration;
    if (duration) seekTime(duration * event.target.value / 1000);
  };
  $("#localBtn").onclick = async () => {
    if (window.musicDock?.pickFiles) {
      try { await window.musicDock.pickFiles(); } catch { toast("无法选择文件", "请稍后重试。", "error"); }
    } else $("#localFiles").click();
  };
  $("#localFiles").onchange = event => {
    openFiles([...event.target.files]);
    event.target.value = "";
  };
  document.addEventListener("dragover", event => {
    if (!event.dataTransfer) return;
    event.preventDefault();
    if ([...(event.dataTransfer.types || [])].includes("Files")) event.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("drop", event => {
    const transfer = event.dataTransfer;
    if (!transfer) return;
    const hasFiles = [...(transfer.types || [])].includes("Files") || transfer.files?.length || transfer.items?.length;
    if (!hasFiles) return;
    event.preventDefault();
    if (typeof window.handleDroppedFiles === "function") {
      window.handleDroppedFiles(transfer);
      return;
    }
    if (transfer.files.length) openFiles([...transfer.files]);
  });
  const volume = $("#volume");
  function updateVolume() {
    volume.value = audio.muted ? 0 : Math.round(audio.volume * 100);
    volume.style.setProperty("--pct", volume.value + "%");
    $("#muteBtn").replaceChildren(icon(+volume.value ? "sound" : "mute"));
    $("#muteBtn").title = +volume.value ? "静音" : "取消静音";
    $("#muteBtn").setAttribute("aria-label", $("#muteBtn").title);
  }
  audio.volume = Math.max(0, Math.min(1, Number(localStorage.getItem("musicdock.volume") ?? .8) || 0));
  updateVolume();
  audio.onvolumechange = updateVolume;
  volume.oninput = () => {
    audio.muted = false;
    audio.volume = volume.value / 100;
    localStorage.setItem("musicdock.volume", audio.volume);
  };
  $("#muteBtn").onclick = () => {
    if (!audio.volume) { audio.volume = .8; audio.muted = false; }
    else audio.muted = !audio.muted;
  };
  $("#lyricFollow").onclick = followLyrics;
  for (const event of ["wheel", "touchmove"]) $("#verses").addEventListener(event, browseLyrics, { passive: true });
  $("#verses").addEventListener("keydown", (event) => {
    if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"].includes(event.key)) browseLyrics();
  });
  new ResizeObserver(() => centerLine(false)).observe($("#verses"));
  audio.onended = () => {
    const track = state.playing;
    if (track) clearProgress(track);
    if (consumeTrackEndSleep()) return;
    advance(1, true);
  };
  audio.onloadedmetadata = () => {
    let target = null;
    if (deck.pendingSeek != null) { target = deck.pendingSeek; deck.pendingSeek = null; }
    else if (deck.resumeCandidate) { target = deck.resumeCandidate; }
    deck.resumeCandidate = 0;
    if (target != null && Number.isFinite(audio.duration) && target > 0) {
      const pos = Math.min(target, Math.max(0, audio.duration - 0.5));
      if (pos > 1) {
        audio.currentTime = pos;
        if (pos >= 5) {
          const info = deck.resumeInfo;
          const title = state.playing?.title || "";
          if (info?.fromSession) toast("已恢复上次播放", `${title} · 从 ${fmtDuration(pos)} 继续`, "info", 3000);
          else if (info?.track === state.playing) toast("已回到上次进度", `${title} · ${fmtDuration(pos)}`, "info", 2000);
        }
      }
    }
    const track = state.playing;
    if (track && track.kind === "localfile" && Number.isFinite(audio.duration) && audio.duration > 0 && !track.duration) {
      track.duration = Math.round(audio.duration);
    }
    updatePlayerProgress();
  };
  audio.ontimeupdate = updatePlayerProgress;
  audio.onseeked = updatePlayerProgress;
  audio.addEventListener("pause", () => {
    if (state.playing) saveProgress();
  });
  audio.onerror = () => {
    if (!state.playing) return;
    if (state.playing.kind === "preview") {
      tryFallbackSource();
      return;
    }
    if (state.playing.kind === "localfile") {
      const cur = state.playing;
      if (cur.exists === false) {
        toast("无法播放", "原文件已被移动或删除，请到「文件夹来源」重新扫描。", "error", 4200);
        return;
      }
      const ext = String(cur.ext || "").toLowerCase();
      if (["ape", "wma", "alac", "aiff", "aif"].includes(ext)) {
        toast("无法播放", `${ext.toUpperCase()} 需要解码组件：请确认安装目录里有 ffmpeg.exe，或原文件没有损坏。`, "error", 5200);
      } else {
        toast("无法播放", "原文件可能已不可读取，请检查文件位置和音频格式。", "error", 4200);
      }
      return;
    }
    toast("无法播放", "请检查文件位置和音频格式。", "error");
  };
  if ("mediaSession" in navigator) {
    const handlers = {
      play: playAudio,
      pause: () => audio.pause(),
      previoustrack: () => ((audio.currentTime || 0) > 3 ? seekTime(0) : advance(-1)),
      nexttrack: () => advance(1),
      stop: () => {
        audio.pause();
        seekTime(0);
      },
    };
    for (const [key, fn] of Object.entries(handlers)) {
      try { navigator.mediaSession.setActionHandler(key, fn); } catch { /* 忽略不支持的按键 */ }
    }
  }
  const flush = () => {
    if (!state.playing) return;
    saveProgress();
    saveSession();
  };
  window.addEventListener("beforeunload", flush);
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) flush();
  });
}
