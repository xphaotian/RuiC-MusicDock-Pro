/* 右键菜单 + 标签编辑：把歌名/歌手/专辑/年份/流派/歌词直接写进音频文件。
   - 远程曲库（kind=library）：走 /api/library/{id}/tags 读写磁盘上的音频文件；
   - 本地文件夹（kind=localfile）：把 IndexedDB 里的音频副本上传到 /tags/read、/tags/edit，
     改完再用 LocalFiles.replaceFile 写回；
   - 「用 MusicTag 编辑」把请求转给后端，启动 D://tools//MusicTag//MusicTag.exe：
     曲库歌曲直接传磁盘路径；本地文件夹歌曲先把副本上传到后端暂存（musictag/stage），
     让 MusicTag 改副本，之后右键「从文件重新读取标签」把副本读回来替换本地索引。 */

const TAG_TEXT_KEYS = ["title", "artist", "album", "album_artist", "year", "track", "disc", "genre", "comment"];

function splitTagArtists(text) {
  return String(text || "")
    .split(/\s*[/、;；]\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function tagFileExt(name, fallback = "") {
  const match = String(name || "").match(/\.([A-Za-z0-9]{1,6})$/);
  return String(match ? match[1] : fallback || "mp3").toLowerCase();
}

function buildTagQuery(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    search.set(key, String(value));
  }
  return search.toString();
}

/* ---------- 右键菜单 ---------- */

function closeCtxMenu() {
  const menu = $("#ctxMenu");
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  menu.replaceChildren();
}

function ctxMenuItem(item) {
  if (item.separator) return el("div", { class: "ctx-sep", role: "separator" });
  const button = el(
    "button",
    {
      type: "button",
      class: `ctx-item${item.danger ? " is-danger" : ""}`,
      role: "menuitem",
      title: item.title || item.hint || item.label,
      disabled: Boolean(item.disabled),
    },
    el("span", { class: "ctx-ico" }, item.icon ? icon(item.icon) : null),
    el("span", { class: "ctx-label", text: item.label }),
    item.hint ? el("span", { class: "ctx-hint", text: item.hint }) : null
  );
  if (!item.disabled) {
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      closeCtxMenu();
      Promise.resolve()
        .then(() => item.onSelect?.())
        .catch((error) => toast("操作失败", error?.message || "请稍后再试", "error"));
    });
  }
  return button;
}

function openCtxMenu(x, y, items) {
  const menu = $("#ctxMenu");
  if (!menu) return;
  const list = (items || []).filter(Boolean);
  if (!list.length) return;
  menu.replaceChildren(...list.map(ctxMenuItem));
  menu.hidden = false;
  menu.style.left = "0px";
  menu.style.top = "0px";
  const rect = menu.getBoundingClientRect();
  const pad = 8;
  const left = Math.max(pad, Math.min(x, window.innerWidth - rect.width - pad));
  const top = Math.max(pad, Math.min(y, window.innerHeight - rect.height - pad));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;
  menu.querySelector(".ctx-item:not(:disabled)")?.focus({ preventScroll: true });
}

/** 让右键菜单复用 handleLibraryAction 里已经写好的「下载封面 / 定位文件 / 删除」逻辑。 */
function triggerLibraryAction(item, act) {
  const row = el("div", { class: "lib-row", dataset: { id: String(item.id) } });
  const button = el("button", { type: "button", dataset: { lib: act, id: String(item.id) } });
  row.append(button);
  return handleLibraryAction({ target: button });
}

async function copyTextToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("已复制", text, "success", 1800);
  } catch {
    toast("复制失败", "当前环境不允许写入剪贴板。", "error");
  }
}

function libraryMenuItems(item) {
  const local = item.kind === "localfile";
  return [
    { label: "播放", icon: "play", onSelect: () => playLibraryItem(item) },
    { label: "加入歌单", icon: "plus", onSelect: () => openAddToPlaylist([playlistSongKey(item)]) },
    { separator: true },
    { label: "编辑标签与歌词", icon: "edit", onSelect: () => openTagEditor(item) },
    { label: "用 MusicTag 编辑", icon: "tag", onSelect: () => musicTagLaunch(item) },
    { label: "从文件重新读取标签", icon: "refresh", onSelect: () => reloadTagsFromFile(item) },
    { separator: true },
    ...(local && !LocalFiles.isReference()
      ? []
      : [{ label: "在文件夹中显示", icon: "folder", onSelect: () => triggerLibraryAction(item, "reveal") }]),
    {
      label: local ? "保存专辑封面" : "下载专辑封面",
      icon: "download",
      onSelect: () => triggerLibraryAction(item, "cover"),
    },
    { separator: true },
    {
      label: local ? "从曲库移除" : "删除这首歌",
      icon: "trash",
      danger: true,
      onSelect: () => triggerLibraryAction(item, "delete"),
    },
  ];
}

function trackMenuItems(track, play) {
  const copyText = [track.title, track.artist_text].filter(Boolean).join(" - ");
  return [
    { label: "试听", icon: "play", onSelect: () => play() },
    { label: "下载到曲库", icon: "download", onSelect: () => enqueueTracks([track]) },
    { separator: true },
    { label: "复制歌名与歌手", icon: "note", onSelect: () => copyTextToClipboard(copyText) },
  ];
}

function initContextMenus() {
  document.addEventListener(
    "pointerdown",
    (event) => {
      const menu = $("#ctxMenu");
      if (!menu || menu.hidden) return;
      if (!menu.contains(event.target)) closeCtxMenu();
    },
    true
  );
  document.addEventListener(
    "keydown",
    (event) => {
      const menu = $("#ctxMenu");
      if (!menu || menu.hidden) return;
      const items = $$(".ctx-item:not(:disabled)", menu);
      if (!items.length) {
        closeCtxMenu();
        return;
      }
      const index = items.indexOf(document.activeElement);
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeCtxMenu();
      } else if (event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        items[(index + 1) % items.length].focus();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        items[(index - 1 + items.length) % items.length].focus();
      } else if (event.key === "Home") {
        event.preventDefault();
        event.stopPropagation();
        items[0].focus();
      } else if (event.key === "End") {
        event.preventDefault();
        event.stopPropagation();
        items[items.length - 1].focus();
      } else if (event.key === "Tab") {
        closeCtxMenu();
      }
    },
    true
  );
  document.addEventListener("scroll", closeCtxMenu, true);
  window.addEventListener("resize", closeCtxMenu);
  window.addEventListener("blur", closeCtxMenu);
  // 桌面版（WebView2）会弹出自带的「返回 / 刷新 / 另存为 / 打印」菜单，统一屏蔽；输入框保留系统菜单
  document.addEventListener("contextmenu", (event) => {
    if (!window.musicDock) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest("input, textarea, [contenteditable='true']")) return;
    event.preventDefault();
  });

  $("#libraryList")?.addEventListener("contextmenu", (event) => {
    const row = event.target.closest(".lib-row[data-id]");
    if (!row) return;
    const item = state.library.find((entry) => String(entry.id) === row.dataset.id);
    if (!item) return;
    event.preventDefault();
    closeCtxMenu();
    openCtxMenu(event.clientX, event.clientY, libraryMenuItems(item));
  });
  $("#results")?.addEventListener("contextmenu", (event) => {
    const row = event.target.closest(".track-row[data-uid]");
    if (!row) return;
    const track = state.results.get(row.dataset.uid);
    if (!track) return;
    event.preventDefault();
    closeCtxMenu();
    openCtxMenu(event.clientX, event.clientY, trackMenuItems(track, () => playTrack(track)));
  });
  $("#discoverList")?.addEventListener("contextmenu", (event) => {
    const row = event.target.closest(".track-row[data-uid]");
    if (!row) return;
    const track = (discoverState.tracks || []).find((entry) => entry.uid === row.dataset.uid);
    if (!track) return;
    event.preventDefault();
    closeCtxMenu();
    openCtxMenu(event.clientX, event.clientY, trackMenuItems(track, () => playDiscoverTrack(track)));
  });
}

/* ---------- MusicTag 集成 ---------- */

const MUSICTAG_STAGE_KEY = "musicdock.musictag.stage.v1";

function readMusicTagStages() {
  try {
    const map = JSON.parse(localStorage.getItem(MUSICTAG_STAGE_KEY) || "{}");
    return map && typeof map === "object" && !Array.isArray(map) ? map : {};
  } catch {
    return {};
  }
}

function musicTagStageOf(id) {
  const entry = readMusicTagStages()[String(id)];
  return entry && typeof entry.token === "string" && entry.token ? entry : null;
}

function rememberMusicTagStage(id, token, name) {
  try {
    const cutoff = Date.now() - 14 * 24 * 3600 * 1000;
    const map = readMusicTagStages();
    const next = {};
    for (const [key, entry] of Object.entries(map)) {
      if (key !== String(id) && Number(entry?.at || 0) > cutoff) next[key] = entry;
    }
    next[String(id)] = { token, name, at: Date.now() };
    localStorage.setItem(MUSICTAG_STAGE_KEY, JSON.stringify(next));
  } catch { /* 记录失败只影响回读副本，不影响编辑 */ }
}

function forgetMusicTagStage(id) {
  try {
    const map = readMusicTagStages();
    if (!(String(id) in map)) return;
    delete map[String(id)];
    localStorage.setItem(MUSICTAG_STAGE_KEY, JSON.stringify(map));
  } catch { /* ignore */ }
}

function newMusicTagToken() {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${Date.now().toString(36)}${rand}`.slice(0, 48);
}

const MUSICTAG_MISSING_HINT = "请确认 MusicTag 已安装（默认 " + String.raw`D:/tools/MusicTag/MusicTag.exe` + "）。";

async function musicTagLaunchLocal(item) {
  if (LocalFiles.isReference()) {
    try {
      await LocalFiles.musicTag(item.id);
      toast(
        "已用 MusicTag 打开原文件",
        `目标歌曲：${item.title}。改的是原文件本身；保存后回到音乐坞，右键「从文件重新读取标签」即可同步到索引。`,
        "success",
        5600
      );
    } catch (error) {
      const message = String(error?.message || "");
      toast(
        "无法启动 MusicTag",
        /不支持/.test(message) ? MUSICTAG_MISSING_HINT : message || MUSICTAG_MISSING_HINT,
        "error",
        5200
      );
    }
    return;
  }
  let file;
  try {
    file = await LocalFiles.getFile(item.id);
  } catch {
    file = null;
  }
  if (!file) {
    toast("找不到音频文件", "本地索引里没有这首歌的副本，请重新扫描文件夹后再试。", "error", 4200);
    return;
  }
  const token = newMusicTagToken();
  const ext = tagFileExt(file.name || item.name || item.ext, item.ext);
  const name = file.name || `${item.title || "audio"}.${ext}`;
  let response;
  try {
    response = await fetch(
      `musictag/stage?token=${encodeURIComponent(token)}&name=${encodeURIComponent(name)}&ext=${encodeURIComponent(ext)}`,
      { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file }
    );
  } catch {
    toast("无法启动 MusicTag", "无法连接到音乐坞本地服务。", "error", 5200);
    return;
  }
  if (response.status === 404 || response.status === 405) {
    toast("无法启动 MusicTag", "当前运行的后端不支持调起 MusicTag，请使用 Windows 桌面版。", "error", 4200);
    return;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    toast("无法启动 MusicTag", payload.detail || MUSICTAG_MISSING_HINT, "error", 5200);
    return;
  }
  rememberMusicTagStage(item.id, token, name);
  toast(
    "已用 MusicTag 打开副本",
    `目标歌曲：${item.title}。本地歌曲改的是副本，在 MusicTag 里保存后，回到音乐坞右键「从文件重新读取标签」，修改会同步回本地曲库。`,
    "success",
    6200
  );
}

async function musicTagLaunch(item) {
  if (!item) return;
  if (item.kind === "localfile") return musicTagLaunchLocal(item);
  if (item.kind !== "library") return;
  try {
    await api("api/musictag", { method: "POST", body: JSON.stringify({ id: Number(item.id) }) });
    toast(
      "已打开 MusicTag",
      `目标歌曲：${item.title}。在 MusicTag 里保存后，回到音乐坞右键「从文件重新读取标签」同步曲库信息。`,
      "success",
      5200
    );
  } catch (error) {
    const message = String(error?.message || "");
    if (/404|Not Found/i.test(message)) {
      toast("无法启动 MusicTag", "当前运行的后端不支持调起 MusicTag，请使用 Windows 桌面版。", "error", 4200);
      return;
    }
    toast("无法启动 MusicTag", message || MUSICTAG_MISSING_HINT, "error", 5200);
  }
}

/* ---------- 读取 / 写回音频标签 ---------- */

async function readFileTags(file, ext) {
  let response;
  try {
    response = await fetch(`tags/read?ext=${encodeURIComponent(ext)}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
  } catch {
    throw new Error("无法连接到音乐坞本地服务");
  }
  if (response.status === 404 || response.status === 405) {
    throw new Error("当前运行的后端不支持读取音频标签，请使用 Windows 桌面版。");
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.detail || `读取标签失败（${response.status}）`);
  return payload;
}

async function writeFileTags(file, ext, fields) {
  const query = buildTagQuery({ ext, ...fields });
  let response;
  try {
    response = await fetch(`tags/edit?${query}`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: file,
    });
  } catch {
    throw new Error("无法连接到音乐坞本地服务");
  }
  if (response.status === 404 || response.status === 405) {
    throw new Error("当前运行的后端不支持写入音频标签，请使用 Windows 桌面版。");
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.detail || `写入标签失败（${response.status}）`);
  }
  return response.blob();
}

/** 把改好的条目同步进 state / 队列 / 正在播放的歌曲，并刷新当前视图。 */
function applyEditedItem(previous, updated, lyricsChanged = false) {
  const local = previous.kind === "localfile";
  const kind = local ? "localfile" : "library";
  const id = String(previous.id);
  if (local) {
    state.localSongs = (state.localSongs || []).map((entry) =>
      String(entry.id) === id ? { ...entry, ...updated, kind } : entry
    );
  } else {
    state.remoteLibrary = (state.remoteLibrary || []).map((entry) =>
      String(entry.id) === id ? { ...entry, ...updated, kind } : entry
    );
  }
  rebuildLibrary();
  updateLibrarySummary();
  if (typeof refreshLibraryStats === "function") refreshLibraryStats();
  if (Array.isArray(deck?.list)) {
    for (const entry of deck.list) {
      if (entry && entry.kind === kind && String(entry.id) === id) Object.assign(entry, updated);
    }
  }
  if (state.playing && state.playing.kind === kind && String(state.playing.id) === id) {
    Object.assign(state.playing, updated);
    if (typeof showTitle === "function") showTitle(state.playing);
    if (lyricsChanged && typeof loadLyrics === "function") loadLyrics("", { force: true });
  }
  if (state.view === "library") renderLibrary();
  if (state.view === "playlists") renderPlaylists();
}

async function saveItemTags(item, fields, originalLyrics) {
  const local = item.kind === "localfile";
  const lyricsChanged = fields.lyrics.trim() !== String(originalLyrics || "").trim();
  if (local && LocalFiles.isReference()) {
    // 引用模式：直接写回原文件标签（同时写同名 .lrc），索引由后端刷新。
    const updated = await LocalFiles.saveTags(item.id, fields);
    if (!updated) throw new Error("本地索引里找不到这首歌，可能已被移除。");
    applyEditedItem(item, { ...updated, kind: "localfile" }, lyricsChanged);
    return updated;
  }
  if (local) {
    const file = await LocalFiles.getFile(item.id);
    if (!file) throw new Error("本地索引里找不到这首歌的音频文件，请重新导入文件夹。");
    const blob = await writeFileTags(file, tagFileExt(file.name, item.ext), fields);
    const nextFile = new File([blob], file.name, {
      type: file.type || "application/octet-stream",
      lastModified: Date.now(),
    });
    const artist = fields.artist.trim();
    const lyricText = fields.lyrics.trim();
    const patch = {
      title: fields.title.trim() || item.title || file.name.replace(/\.[^.]+$/, ""),
      artist,
      artists: splitTagArtists(artist),
      artist_text: artist || "未知艺术家",
      album: fields.album.trim(),
      lrc: lyricText,
      lrcTranslated: lyricsChanged ? "" : item.lrcTranslated || "",
      lyricSource: lyricsChanged ? (lyricText ? "文件标签" : "") : item.lyricSource || "",
    };
    const updated = await LocalFiles.replaceFile(item.id, nextFile, patch);
    if (!updated) throw new Error("本地索引里找不到这首歌，可能已被移除。");
    applyEditedItem(item, { ...updated, kind: "localfile" }, lyricsChanged);
    return updated;
  }
  const payload = { ...fields, save_lrc: true };
  const updated = await api(`api/library/${item.id}/tags`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  applyEditedItem(item, { ...updated, kind: "library" }, lyricsChanged);
  return updated;
}

async function reloadTagsFromFile(item) {
  try {
    if (item.kind === "localfile" && LocalFiles.isReference()) {
      const updated = await LocalFiles.reloadTags(item.id);
      if (!updated) throw new Error("本地索引里找不到这首歌。");
      const lyricsChanged = String(updated.lrc || "").trim() !== String(item.lrc || "").trim();
      applyEditedItem(item, { ...updated, kind: "localfile" }, lyricsChanged);
      toast("已重新读取标签", updated.title || item.title, "success");
      return;
    }
    if (item.kind === "localfile") {
      const file = await LocalFiles.getFile(item.id);
      if (!file) throw new Error("本地索引里找不到这首歌的音频文件。");
      let fields = null;
      let replacement = null;
      let viaMusicTag = false;
      const stage = musicTagStageOf(item.id);
      if (stage) {
        const infoRes = await fetch(`musictag/stage?token=${encodeURIComponent(stage.token)}`).catch(() => null);
        if (infoRes?.status === 404) {
          forgetMusicTagStage(item.id);
        } else if (infoRes?.ok) {
          const info = await infoRes.json().catch(() => null);
          const fileRes = await fetch(`musictag/stage/file?token=${encodeURIComponent(stage.token)}`).catch(() => null);
          if (info?.fields && fileRes?.ok) {
            fields = info.fields;
            replacement = await fileRes.blob();
            viaMusicTag = true;
          }
        }
      }
      if (!fields) fields = await readFileTags(file, tagFileExt(file.name, item.ext));
      const artist = String(fields.artist || "").trim();
      const patch = {
        title: String(fields.title || "").trim() || item.title,
        artist,
        artists: splitTagArtists(artist),
        artist_text: artist || "未知艺术家",
        album: String(fields.album || "").trim(),
      };
      if (fields.art) patch.cover = fields.art;
      let lyricsChanged = false;
      if (viaMusicTag) {
        const lyricText = String(fields.lyrics || "").trim();
        lyricsChanged = lyricText !== String(item.lrc || "").trim();
        patch.lrc = lyricText;
        if (lyricsChanged) {
          patch.lrcTranslated = "";
          patch.lyricSource = lyricText ? "文件标签" : "";
        }
      }
      const nextFile = replacement
        ? new File([replacement], file.name, { type: file.type || "application/octet-stream", lastModified: Date.now() })
        : file;
      const updated = await LocalFiles.replaceFile(item.id, nextFile, patch);
      if (!updated) throw new Error("本地索引里找不到这首歌。");
      applyEditedItem(item, { ...updated, kind: "localfile" }, lyricsChanged);
      toast(viaMusicTag ? "已同步 MusicTag 的修改" : "已重新读取标签", updated.title || item.title, "success");
      return;
    }
    const updated = await api(`api/library/${item.id}/refresh-tags`, { method: "POST", body: "{}" });
    applyEditedItem(item, { ...updated, kind: "library" }, false);
    toast("已重新读取标签", updated.title || item.title, "success");
  } catch (error) {
    toast("重新读取失败", error?.message || "请稍后再试", "error");
  }
}

/* ---------- 标签编辑弹窗 ---------- */

async function searchTagCandidates(keyword) {
  const payload = await apiWithTimeout(
    `api/search?q=${encodeURIComponent(keyword)}&sources=netease,qq,kuwo,kugou&limit=6`,
    9000
  );
  const out = [];
  for (const key of ["netease", "qq", "kuwo", "kugou"]) {
    const tracks = payload?.results?.[key]?.tracks;
    if (Array.isArray(tracks)) for (const track of tracks) out.push(track);
  }
  return out;
}

function openTagEditor(item) {
  if (!item || (item.kind !== "library" && item.kind !== "localfile")) {
    toast("这首歌暂不支持编辑标签", "请到曲库或本地文件夹里右键歌曲。", "info", 2600);
    return;
  }
  const local = item.kind === "localfile";
  const inputs = {};
  const fallback = {
    title: item.title || "",
    artist: item.artist || (/^(未知艺术家|未知)$/.test(item.artist_text || "") ? "" : item.artist_text || ""),
    album: item.album || "",
    album_artist: "",
    year: "",
    track: "",
    disc: "",
    genre: "",
    comment: "",
  };
  const fieldDefs = [
    { key: "title", label: "歌名", wide: true, placeholder: "歌曲标题" },
    { key: "artist", label: "歌手", wide: true, placeholder: "多个歌手用 / 分隔" },
    { key: "album", label: "专辑", wide: true },
    { key: "album_artist", label: "专辑歌手" },
    { key: "year", label: "年份", placeholder: "如 2024", inputmode: "numeric", maxlength: 4 },
    { key: "genre", label: "流派" },
    { key: "track", label: "音轨号", placeholder: "如 3", inputmode: "numeric", maxlength: 8 },
    { key: "disc", label: "碟号", placeholder: "如 1", inputmode: "numeric", maxlength: 8 },
    { key: "comment", label: "备注", wide: true },
  ];
  const makeInput = (def) => {
    const input = el("input", {
      type: "text",
      autocomplete: "off",
      spellcheck: "false",
      placeholder: def.placeholder || "",
      maxlength: def.maxlength || 512,
      inputmode: def.inputmode || null,
      dataset: { tag: def.key },
    });
    input.value = fallback[def.key] || "";
    inputs[def.key] = input;
    return el(
      "label",
      { class: `te-field${def.wide ? " te-wide" : ""}` },
      el("span", { text: def.label }),
      input
    );
  };
  const lyrics = el("textarea", {
    class: "te-lyrics",
    rows: "9",
    spellcheck: "false",
    placeholder: "粘贴 LRC 歌词或纯文本歌词；留空保存会清除内嵌歌词",
    dataset: { tag: "lyrics" },
  });
  lyrics.value = item.lrc || "";
  inputs.lyrics = lyrics;

  const status = el("span", { class: "te-status", text: "正在读取音频标签…" });
  const candidates = el("div", { class: "te-cands", hidden: true });
  const makeTool = (key, label, iconName) =>
    el("button", { type: "button", class: "btn btn-ghost te-tool", dataset: { te: key } }, icon(iconName), label);
  const matchBtn = makeTool("match", "联网匹配标签", "spark");
  const lyricsBtn = makeTool("lyrics", "获取歌词", "note");
  const musicTagBtn = makeTool("musictag", "用 MusicTag 编辑", "tag");
  const tools = el("div", { class: "te-tools" }, matchBtn, lyricsBtn, musicTagBtn, status);

  const form = el(
    "div",
    { class: "te-form" },
    el(
      "div",
      { class: "te-grid" },
      ...fieldDefs.map(makeInput),
      el(
        "label",
        { class: "te-field te-wide te-lyrics-field" },
        el("span", { text: "歌词" }),
        lyrics
      )
    ),
    el("p", {
      class: "te-hint",
      text: local
        ? LocalFiles.isReference()
          ? "保存后会直接写回原文件夹里的音频文件，并在同目录写一份同名 .lrc 歌词；不会复制文件。"
          : "保存后会把标签写进音乐坞本地索引里的音频副本，不改动原文件夹里的源文件。"
        : "保存后会直接改写磁盘上的音频文件，并在同目录写一份同名 .lrc 歌词。",
    })
  );

  const cancelBtn = el("button", { type: "button", class: "btn btn-ghost" }, "取消");
  const saveBtn = el("button", { type: "button", class: "btn btn-primary", disabled: true }, "保存更改");
  cancelBtn.addEventListener("click", () => closeModal());
  openModal({
    title: `编辑标签 · ${item.title || "未命名"}`,
    body: el("div", { class: "te-editor" }, tools, candidates, form),
    footer: [cancelBtn, saveBtn],
  });

  let originalLyrics = "";
  let saving = false;

  const collectFields = () => {
    const out = {};
    for (const key of TAG_TEXT_KEYS) out[key] = (inputs[key]?.value || "").trim();
    out.lyrics = lyrics.value || "";
    return out;
  };

  const renderCandidates = (tracks) => {
    candidates.replaceChildren();
    if (!tracks.length) {
      candidates.append(el("p", { class: "te-cands-empty", text: "没有搜到同名歌曲，换个写法再试。" }));
      candidates.hidden = false;
      return;
    }
    const list = el(
      "div",
      { class: "te-cand-list" },
      ...tracks.map((track) => {
        const button = el(
          "button",
          {
            type: "button",
            class: "te-cand",
            title: `${track.title || ""} · ${track.artist_text || ""} · ${sourceMeta(track.source).name}`,
          },
          el("strong", { text: track.title || "未命名" }),
          el("span", { text: [track.artist_text, track.album].filter(Boolean).join(" · ") || "—" }),
          el("em", { text: sourceMeta(track.source).short })
        );
        button.addEventListener("click", async () => {
          if (track.title) inputs.title.value = track.title;
          if (track.artist_text) inputs.artist.value = track.artist_text;
          if (track.album) inputs.album.value = track.album;
          if (!track.uid) {
            toast("已填入标签", "记得点「保存更改」。", "success", 2200);
            return;
          }
          try {
            const payload = await apiWithTimeout(`api/lyrics/${encodeURIComponent(track.uid)}`, 8000);
            const data = payload?.lyrics || payload || {};
            const lrc = String(data.lrc || "");
            if (lrc.trim()) {
              lyrics.value = lrc;
              const sourceName = lyricsSourceName(data.source || track.source) || sourceMeta(track.source).name;
              toast("已填入标签和歌词", `${track.title} · ${sourceName}`, "success", 2600);
            } else {
              toast("已填入标签", "这首没有公开歌词，可以再点「获取歌词」按歌名匹配。", "info", 3000);
            }
          } catch {
            toast("已填入标签", "歌词没取到，可以再点「获取歌词」重试。", "info", 2800);
          }
        });
        return button;
      })
    );
    candidates.append(
      el("p", { class: "te-cands-head", text: `找到 ${tracks.length} 个候选，点一首填入标签与歌词` }),
      list
    );
    candidates.hidden = false;
  };

  matchBtn.addEventListener("click", async () => {
    const keyword = [inputs.title.value.trim(), inputs.artist.value.trim()].filter(Boolean).join(" ");
    if (!keyword) {
      toast("先填歌名", "有了歌名才能联网匹配标签。", "info", 2200);
      inputs.title.focus();
      return;
    }
    matchBtn.disabled = true;
    status.textContent = "正在联网匹配标签…";
    status.classList.remove("is-ok", "is-error");
    try {
      const tracks = await searchTagCandidates(keyword);
      renderCandidates(tracks.slice(0, 8));
      status.textContent = "";
    } catch (error) {
      status.textContent = `联网匹配失败：${error?.message || "请检查网络"}`;
      status.classList.add("is-error");
    } finally {
      matchBtn.disabled = false;
    }
  });

  lyricsBtn.addEventListener("click", async () => {
    const title = inputs.title.value.trim();
    const artist = inputs.artist.value.trim();
    if (!title) {
      toast("先填歌名", "有了歌名才能联网匹配歌词。", "info", 2200);
      inputs.title.focus();
      return;
    }
    lyricsBtn.disabled = true;
    status.textContent = "正在联网获取歌词…";
    status.classList.remove("is-ok", "is-error");
    try {
      const matched = await matchOnlineLyrics(
        { title, artist_text: artist || "未知艺术家", duration: Number(item.duration) || 0 },
        { force: true }
      );
      if (!matched?.lrc?.trim()) {
        status.textContent = "没有找到匹配的歌词";
        status.classList.add("is-error");
        toast("没有找到匹配歌词", `「${title}」可以换种写法，或直接把歌词粘贴进来。`, "info", 3200);
        return;
      }
      lyrics.value = matched.lrc;
      status.textContent = "";
      toast("歌词已填入", `来源：${matched.sourceName || "在线歌词"}，记得点「保存更改」。`, "success", 3000);
    } catch (error) {
      status.textContent = `获取歌词失败：${error?.message || "请检查网络"}`;
      status.classList.add("is-error");
    } finally {
      lyricsBtn.disabled = false;
    }
  });

  musicTagBtn.addEventListener("click", () => {
    // 本地歌曲交给 MusicTag 改的是副本；弹窗里的内容已经过时，先关掉避免旧值覆盖
    if (local) closeModal();
    musicTagLaunch(item);
  });

  saveBtn.addEventListener("click", async () => {
    if (saving) return;
    saving = true;
    saveBtn.disabled = true;
    saveBtn.textContent = "保存中…";
    try {
      const fields = collectFields();
      const updated = await saveItemTags(item, fields, originalLyrics);
      closeModal();
      toast("标签已保存", updated?.title || fields.title || item.title, "success");
    } catch (error) {
      toast("保存失败", error?.message || "请稍后再试", "error", 4200);
      saveBtn.disabled = false;
      saveBtn.textContent = "保存更改";
    } finally {
      saving = false;
    }
  });

  (async () => {
    try {
      let fields;
      if (local && LocalFiles.isReference()) {
        fields = await LocalFiles.readTags(item.id);
      } else if (local) {
        const file = await LocalFiles.getFile(item.id);
        if (!file) throw new Error("本地索引里找不到这首歌的音频文件，请重新导入文件夹。");
        fields = await readFileTags(file, tagFileExt(file.name, item.ext));
      } else {
        fields = await api(`api/library/${item.id}/tags`);
      }
      for (const [key, input] of Object.entries(inputs)) {
        if (key === "lyrics") continue;
        const value = fields?.[key];
        if (typeof value === "string" && value.trim()) input.value = value;
      }
      const fileLyrics = String(fields?.lyrics || "");
      originalLyrics = fileLyrics;
      if (fileLyrics.trim()) lyrics.value = fileLyrics;
      status.textContent = local ? "已读取本地音频标签" : "已读取文件标签";
      status.classList.add("is-ok");
    } catch (error) {
      status.textContent = `读取失败：${error?.message || "未知错误"}`;
      status.classList.add("is-error");
    } finally {
      saveBtn.disabled = false;
    }
  })();
}
