/* 本机歌单：保存在 localStorage；歌单条目引用曲库 id 或本地文件夹索引 id。 */
const PLAYLIST_KEY = "musicdock.playlists.v1";

function playlistSongKey(item) {
  if (!item) return "";
  if (item.kind === "localfile") return `lf:${item.id}`;
  if (item.kind === "library") return `lib:${item.id}`;
  if (item.id !== undefined && item.id !== null) {
    // 曲库条目（未带 kind 时按 id 形态判断）
    return typeof item.id === "string" && item.id.startsWith("lf") ? `lf:${item.id}` : `lib:${item.id}`;
  }
  return "";
}

function splitPlaylistKey(key) {
  const text = String(key || "");
  const cut = text.indexOf(":");
  return cut < 0 ? [text, ""] : [text.slice(0, cut), text.slice(cut + 1)];
}

function allLibrarySongs() {
  return Array.isArray(state.library) ? state.library : [];
}

function resolvePlaylistKey(key) {
  const [type, id] = splitPlaylistKey(key);
  const songs = allLibrarySongs();
  if (type === "lf") return songs.find((song) => song.kind === "localfile" && String(song.id) === id) || null;
  return songs.find((song) => song.kind !== "localfile" && String(song.id) === id) || null;
}

function normalizePlaylist(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" && raw.id ? raw.id : `pl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const name = String(raw.name || "").trim() || "未命名歌单";
  const items = [];
  const seen = new Set();
  for (const entry of Array.isArray(raw.items) ? raw.items : []) {
    const key = String(entry?.key || "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    items.push({
      key,
      title: String(entry.title || ""),
      artist: String(entry.artist || ""),
      addedAt: entry.addedAt || new Date().toISOString(),
    });
  }
  return { id, name, createdAt: raw.createdAt || new Date().toISOString(), items };
}

function loadPlaylists() {
  let list = [];
  try {
    const raw = JSON.parse(localStorage.getItem(PLAYLIST_KEY) || "[]");
    if (Array.isArray(raw)) list = raw;
  } catch { /* 本地数据损坏时从空歌单开始 */ }
  state.playlists = list.map(normalizePlaylist).filter(Boolean);
  if (!state.playlists.some((pl) => pl.id === state.activePlaylist)) {
    state.activePlaylist = state.playlists[0]?.id || null;
  }
}

function savePlaylists() {
  try {
    localStorage.setItem(PLAYLIST_KEY, JSON.stringify(state.playlists));
    return true;
  } catch {
    toast("歌单保存失败", "本机存储空间不足或已被禁用。", "error");
    return false;
  }
}

function getPlaylist(id) {
  return state.playlists.find((pl) => pl.id === id) || null;
}

function createPlaylist(name, keys = []) {
  const playlist = {
    id: `pl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    name: String(name).trim().slice(0, 40) || "未命名歌单",
    createdAt: new Date().toISOString(),
    items: [],
  };
  state.playlists.unshift(playlist);
  state.activePlaylist = playlist.id;
  if (keys.length) addKeysToPlaylist(playlist.id, keys, { silent: true });
  else savePlaylists();
  return playlist;
}

function addKeysToPlaylist(playlistId, keys, { silent = false } = {}) {
  const playlist = getPlaylist(playlistId);
  if (!playlist) return 0;
  const existing = new Set(playlist.items.map((item) => item.key));
  let added = 0;
  for (const key of keys) {
    if (!key || existing.has(key)) continue;
    const song = resolvePlaylistKey(key);
    if (!song) continue;
    playlist.items.push({
      key,
      title: song.title || "",
      artist: song.artist_text || "",
      addedAt: new Date().toISOString(),
    });
    existing.add(key);
    added += 1;
  }
  if (added && !silent) {
    savePlaylists();
    toast("已加入歌单", `「${playlist.name}」新增 ${added} 首`, "success", 2000);
  } else if (added) {
    savePlaylists();
  } else if (!silent) {
    toast("歌曲已在歌单里", `「${playlist.name}」`, "info", 1800);
  }
  if (state.view === "playlists") renderPlaylists();
  return added;
}

function removeKeysFromPlaylist(playlistId, keys) {
  const playlist = getPlaylist(playlistId);
  if (!playlist) return;
  const drop = new Set(keys);
  playlist.items = playlist.items.filter((item) => !drop.has(item.key));
  savePlaylists();
  if (typeof syncLikeUI === "function") syncLikeUI();
  else if (state.view === "playlists") renderPlaylists();
}

/* ---------- 点赞：喜欢的歌曲自动进入「我喜欢」歌单 ---------- */

const LIKED_PLAYLIST_ID = "liked";
const LIKED_PLAYLIST_NAME = "我喜欢";

function isLikedPlaylist(playlist) {
  return Boolean(playlist && playlist.id === LIKED_PLAYLIST_ID);
}

/** 「我喜欢」歌单：优先按固定 id 找；老数据里已有同名歌单就直接沿用，并把它改成固定 id。 */
function getLikedPlaylist() {
  return (
    (state.playlists || []).find((pl) => pl.id === LIKED_PLAYLIST_ID) ||
    (state.playlists || []).find((pl) => pl.name === LIKED_PLAYLIST_NAME) ||
    null
  );
}

function ensureLikedPlaylist() {
  let playlist = getLikedPlaylist();
  if (playlist) {
    if (playlist.id !== LIKED_PLAYLIST_ID) {
      const oldId = playlist.id;
      playlist.id = LIKED_PLAYLIST_ID;
      if (state.activePlaylist === oldId) state.activePlaylist = LIKED_PLAYLIST_ID;
      savePlaylists();
    }
    return playlist;
  }
  playlist = {
    id: LIKED_PLAYLIST_ID,
    name: LIKED_PLAYLIST_NAME,
    createdAt: new Date().toISOString(),
    items: [],
  };
  state.playlists.unshift(playlist);
  savePlaylists();
  return playlist;
}

function isKeyLiked(key) {
  if (!key) return false;
  const playlist = getLikedPlaylist();
  return Boolean(playlist && playlist.items.some((item) => item.key === key));
}

function isTrackLiked(track) {
  return Boolean(track && isKeyLiked(playlistSongKey(track)));
}

/** 播放条上的爱心按钮：随当前歌曲同步「已喜欢 / 未喜欢」。 */
function updatePlayerLike() {
  const btn = $("#playerLike");
  if (!btn) return;
  const track = state.playing;
  const can = Boolean(track && ["library", "localfile"].includes(track.kind) && playlistSongKey(track));
  btn.hidden = !can;
  if (!can) return;
  const liked = isTrackLiked(track);
  btn.classList.toggle("is-liked", liked);
  btn.setAttribute("aria-pressed", liked ? "true" : "false");
  btn.title = liked ? "取消喜欢（从「我喜欢」移除）" : "喜欢（加入「我喜欢」歌单）";
  btn.setAttribute("aria-label", btn.title);
  btn.replaceChildren(icon(liked ? "heart-fill" : "heart"));
}

/** 歌单数据变化后，把曲库行、播放条与歌单页的爱心状态一起刷新。 */
function syncLikeUI() {
  if (typeof state === "undefined" || !state) return;
  if (typeof $$ === "function") {
    for (const row of $$("#libraryList .lib-row")) {
      const btn = row.querySelector('[data-lib="like"]');
      if (!btn) continue;
      const liked = isKeyLiked(row.dataset.key || "");
      btn.classList.toggle("is-liked", liked);
      btn.setAttribute("aria-pressed", liked ? "true" : "false");
      btn.title = liked ? "取消喜欢（从「我喜欢」移除）" : "喜欢（加入「我喜欢」歌单）";
      btn.setAttribute("aria-label", `${liked ? "取消喜欢" : "喜欢"} ${row.querySelector(".t-title")?.textContent || ""}`.trim());
      btn.replaceChildren(icon(liked ? "heart-fill" : "heart"));
    }
  }
  updatePlayerLike();
  if (state.view === "playlists") renderPlaylists();
}

function toggleTrackLike(track) {
  if (!track) return false;
  if (!["library", "localfile"].includes(track.kind)) {
    toast("这首歌暂不能喜欢", "点赞目前支持曲库和本地文件夹里的歌曲。", "info", 2400);
    return false;
  }
  const key = playlistSongKey(track);
  if (!key) return false;
  const title = track.title || "";
  if (isKeyLiked(key)) {
    const playlist = getLikedPlaylist();
    const oldName = playlist.name;
    removeKeysFromPlaylist(playlist.id, [key]);
    toast("已取消喜欢", `已从「${oldName}」移除 ${title}`.trim(), "info", 2000);
    return false;
  }
  const existed = Boolean(getLikedPlaylist());
  const playlist = ensureLikedPlaylist();
  addKeysToPlaylist(playlist.id, [key], { silent: true });
  toast(
    `已加入「${playlist.name}」`,
    existed ? title : `已自动建好歌单 · ${title}`,
    "success",
    2200
  );
  syncLikeUI();
  return true;
}

function playPlaylist(playlistId, startKey = null) {
  const playlist = getPlaylist(playlistId);
  if (!playlist) return;
  const tracks = [];
  let startIndex = 0;
  for (const entry of playlist.items) {
    const song = resolvePlaylistKey(entry.key);
    if (!song || song.exists === false) continue;
    if (startKey && entry.key === startKey) startIndex = tracks.length;
    tracks.push(deckTrackOf(song));
  }
  if (!tracks.length) {
    toast("歌单里没有可播放的歌曲", "先从曲库添加歌曲到歌单里。", "error");
    return;
  }
  startList(tracks, startIndex, true, { origin: { view: "playlists", playlistId } });
}

/* 从播放条点过来：切到这个歌单，滚动到正在播放的那一首并高亮。找不到时返回 false 让调用方回退。 */
let playlistLocateTimer = 0;
function locateInPlaylist(playlistId, track) {
  const playlist = getPlaylist(playlistId);
  if (!playlist || !track) return Promise.resolve(false);
  const key = track.kind === "localfile"
    ? `lf:${track.id}`
    : track.kind === "library" ? `lib:${track.id}` : "";
  if (!key || !playlist.items.some((item) => item.key === key)) return Promise.resolve(false);
  state.activePlaylist = playlist.id;
  if (state.view === "playlists") renderPlaylists();
  else switchView("playlists");
  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const rows = $$("#playlistMain .pl-track");
        const row = rows.find((node) => node.dataset.key === key);
        if (!row) { resolve(false); return; }
        rows.forEach((node) => node.classList.toggle("is-located", node === row));
        const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
        row.scrollIntoView({ block: "center", behavior: reduce ? "instant" : "smooth" });
        clearTimeout(playlistLocateTimer);
        playlistLocateTimer = setTimeout(() => row.classList.remove("is-located"), 3000);
        resolve(true);
      });
    });
  });
}

/* ---------- 弹窗 ---------- */

function openPlaylistNameDialog({ playlist = null, keys = [] } = {}) {
  const editing = Boolean(playlist);
  const input = el("input", {
    type: "text",
    id: "playlistNameInput",
    class: "pl-name-input",
    value: editing ? playlist.name : "",
    maxlength: "40",
    placeholder: "给歌单起个名字，比如：深夜循环",
    autocomplete: "off",
    spellcheck: "false",
  });
  const form = el("form", { class: "pl-name-form" });
  form.append(input);
  let submitted = false;
  const submit = (event) => {
    event?.preventDefault();
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    if (submitted) return;
    submitted = true;
    closeModal();
    if (editing) {
      playlist.name = name.slice(0, 40);
      savePlaylists();
      if (state.view === "playlists") renderPlaylists();
      toast("歌单已重命名", playlist.name, "success", 1800);
    } else {
      const created = createPlaylist(name, keys);
      state.activePlaylist = created.id;
      toast("歌单已创建", keys.length ? `${created.name} · ${created.items.length} 首` : created.name, "success", 2000);
      if (state.view === "playlists") renderPlaylists();
      else switchView("playlists");
    }
  };
  form.addEventListener("submit", submit);
  openModal({
    title: editing ? "重命名歌单" : "新建歌单",
    body: el(
      "div",
      {},
      el("p", { class: "fine", text: "歌单保存在本机浏览器数据中，不会上传到任何平台。" }),
      form
    ),
    footer: [
      el("button", { class: "btn btn-ghost", type: "button", onclick: closeModal }, "取消"),
      el("button", { class: "btn btn-primary", type: "button", onclick: submit }, editing ? "保存" : "创建"),
    ],
  });
  setTimeout(() => { input.focus(); input.select(); }, 40);
}

function openAddToPlaylist(keys) {
  const picked = [...new Set((keys || []).filter(Boolean))];
  if (!picked.length) return;

  const render = () => {
    const body = el("div", { class: "pl-pick" });
    body.append(el("p", { class: "fine", text: `把 ${picked.length} 首歌曲加入歌单：` }));
    if (!state.playlists.length) {
      body.append(el("p", { class: "pl-empty-hint", text: "还没有歌单，先在下面新建一个。" }));
    }
    const list = el("div", { class: "pl-pick-list" });
    for (const playlist of state.playlists) {
      const have = picked.filter((key) => playlist.items.some((item) => item.key === key)).length;
      const all = have === picked.length;
      const button = el(
        "button",
        {
          type: "button",
          class: `pl-pick-row${all ? " is-on" : ""}`,
          onclick: () => {
            if (all) {
              removeKeysFromPlaylist(playlist.id, picked);
              toast("已从歌单移除", playlist.name, "info", 1600);
            } else {
              addKeysToPlaylist(playlist.id, picked);
            }
            if ($("#modalLayer").hidden) return;
            render();
          },
        },
        icon(all ? "check" : "plus"),
        el("span", { class: "pl-pick-name", text: playlist.name }),
        el("small", { text: all ? `已添加 ${have}/${picked.length}` : `${playlist.items.length} 首` })
      );
      list.append(button);
    }
    body.append(list);

    const input = el("input", {
      type: "text",
      placeholder: "新歌单名称",
      maxlength: "40",
      autocomplete: "off",
      spellcheck: "false",
      "aria-label": "新歌单名称",
    });
    const form = el(
      "form",
      {
        class: "playlist-form pl-quick-form",
        onsubmit: (event) => {
          event.preventDefault();
          const name = input.value.trim();
          if (!name) { input.focus(); return; }
          const created = createPlaylist(name, picked);
          toast("已创建并添加", `${created.name} · ${picked.length} 首`, "success", 2000);
          if ($("#modalLayer").hidden) return;
          render();
        },
      },
      input,
      el("button", { class: "btn btn-primary", type: "submit" }, "新建并添加")
    );
    body.append(form);
    openModal({
      title: "添加到歌单",
      body,
      footer: [el("button", { class: "btn btn-ghost", type: "button", onclick: closeModal }, "完成")],
    });
  };
  render();
}

function openSongPicker(playlistId) {
  const playlist = getPlaylist(playlistId);
  if (!playlist) return;
  const selected = new Set();
  let keyword = "";
  const search = el("input", {
    type: "search",
    class: "pl-pick-search",
    placeholder: "搜索曲库里的歌曲或歌手…",
    "aria-label": "搜索曲库歌曲",
    autocomplete: "off",
    spellcheck: "false",
  });
  const count = el("span", { class: "fine pl-pick-count", text: "已选 0 首" });
  const list = el("div", { class: "pl-pick-list pl-song-list" });
  const footBtn = el("button", { class: "btn btn-primary", type: "button" }, "添加所选");
  const had = new Set(playlist.items.map((item) => item.key));

  const draw = () => {
    list.replaceChildren();
    count.textContent = `已选 ${selected.size} 首`;
    const kw = keyword.trim().toLowerCase();
    const songs = allLibrarySongs();
    const rows = songs.filter((song) => {
      if (!kw) return true;
      return [song.title, song.artist_text, song.album].filter(Boolean).join(" ").toLowerCase().includes(kw);
    });
    if (!rows.length) {
      list.append(el("p", {
        class: "queue-empty",
        text: songs.length ? "没有匹配的歌曲。" : "曲库还是空的，先去下载或导入本地文件夹。",
      }));
      return;
    }
    for (const song of rows) {
      const key = playlistSongKey(song);
      const exists = had.has(key);
      const box = el("input", {
        type: "checkbox",
        checked: selected.has(key),
        disabled: exists,
        "aria-label": `选择 ${song.title}`,
      });
      const row = el("label", { class: `pl-pick-row pl-song-option${exists ? " is-on" : ""}` });
      box.addEventListener("change", () => {
        if (box.checked) selected.add(key);
        else selected.delete(key);
        count.textContent = `已选 ${selected.size} 首`;
        row.classList.toggle("is-picked", box.checked);
      });
      row.append(box, el("span", { class: "pl-pick-name", text: song.title }), el("small", { text: exists ? "已在歌单" : song.artist_text || "" }));
      list.append(row);
    }
  };
  search.addEventListener("input", () => { keyword = search.value; draw(); });
  footBtn.addEventListener("click", () => {
    if (!selected.size) { toast("先勾选要添加的歌曲", "", "info", 1600); return; }
    const added = addKeysToPlaylist(playlistId, [...selected]);
    closeModal();
    renderPlaylists();
    toast("已添加到歌单", `「${playlist.name}」新增 ${added} 首`, "success", 2000);
  });
  openModal({
    title: `添加歌曲到「${playlist.name}」`,
    body: el("div", { class: "pl-picker" }, search, count, list),
    footer: [
      el("button", { class: "btn btn-ghost", type: "button", onclick: closeModal }, "取消"),
      footBtn,
    ],
  });
  draw();
}

async function confirmDeletePlaylist(playlistId) {
  const playlist = getPlaylist(playlistId);
  if (!playlist) return;
  const ok = await confirmDialog(
    "删除这个歌单？",
    `「${playlist.name}」里的 ${playlist.items.length} 首歌会从歌单移除；曲库里的歌曲和本地文件不受影响。`,
    "删除歌单"
  );
  if (!ok) return;
  state.playlists = state.playlists.filter((pl) => pl.id !== playlistId);
  if (state.activePlaylist === playlistId) state.activePlaylist = state.playlists[0]?.id || null;
  savePlaylists();
  if (typeof syncLikeUI === "function") syncLikeUI();
  else renderPlaylists();
  toast("歌单已删除", playlist.name, "success", 1800);
}

/* ---------- 歌单页渲染 ---------- */

function plCover(item) {
  if (item.kind === "localfile") return coverNode({ cover_url: item.cover || item.cover_url || "" }, "pl-cover");
  return coverNode({ cover_url: item.cover_url || "" }, "pl-cover");
}

function renderPlaylists() {
  const side = $("#playlistSide");
  const main = $("#playlistMain");
  if (!side || !main) return;
  const total = state.playlists.length;
  $("#playlistSummary").textContent = total
    ? `共 ${total} 个歌单 · 歌曲来自曲库与导入的本地文件夹`
    : "把曲库和本地文件夹里的歌整理成自己的歌单。";

  side.replaceChildren();
  if (!total) {
    side.append(el("p", { class: "pl-side-empty", text: "还没有歌单" }));
  }
  for (const playlist of state.playlists) {
    const active = playlist.id === state.activePlaylist;
    const likedSide = isLikedPlaylist(playlist);
    const dur = playlist.items.reduce((sum, entry) => {
      const song = resolvePlaylistKey(entry.key);
      return sum + (song?.duration ? Number(song.duration) : 0);
    }, 0);
    side.append(
      el(
        "button",
        {
          type: "button",
          class: `pl-side-item${active ? " is-active" : ""}${likedSide ? " is-liked-playlist" : ""}`,
          title: likedSide ? `${playlist.name} · 在曲库或播放条点 ♥ 自动收进来` : playlist.name,
          onclick: () => {
            state.activePlaylist = playlist.id;
            renderPlaylists();
          },
        },
        el("span", { class: `pl-side-icon${likedSide ? " is-liked" : ""}` }, icon(likedSide ? "heart-fill" : "collection")),
        el(
          "span",
          { class: "pl-side-text" },
          el("strong", { text: playlist.name }),
          el("small", { text: `${playlist.items.length} 首${dur ? ` · ${fmtDuration(dur)}` : ""}` })
        ),
        active ? el("span", { class: "pl-side-eq" }, icon("wave")) : null
      )
    );
  }

  main.replaceChildren();
  const playlist = getPlaylist(state.activePlaylist);
  if (!playlist) {
    main.append(
      el(
        "div",
        { class: "playlist-empty" },
        el("span", { class: "pe-icon" }, icon("collection")),
        el("h2", { text: "还没有歌单" }),
        el("p", { text: "新建一个歌单，把曲库或本地文件夹里的歌整理进来，之后可以整单播放。" }),
        el("button", { class: "btn btn-primary", type: "button", onclick: () => openPlaylistNameDialog() }, icon("plus"), "新建歌单")
      )
    );
    return;
  }

  const resolved = playlist.items.map((entry) => ({ entry, song: resolvePlaylistKey(entry.key) }));
  const totalDuration = resolved.reduce((sum, { song }) => sum + (song?.duration ? Number(song.duration) : 0), 0);
  const playable = resolved.filter(({ song }) => song && song.exists !== false);
  const playingKey = state.playing && ["library", "localfile"].includes(state.playing.kind)
    ? (state.playing.kind === "localfile" ? `lf:${state.playing.id}` : `lib:${state.playing.id}`)
    : "";

  main.append(
    el(
      "header",
      { class: "playlist-head" },
      el(
        "div",
        { class: "pl-head-title" },
        el("span", { class: `pl-big-icon${isLikedPlaylist(playlist) ? " is-liked" : ""}` }, icon(isLikedPlaylist(playlist) ? "heart-fill" : "collection")),
        el(
          "div",
          { class: "pl-head-name" },
          el("h2", { text: playlist.name, title: playlist.name }),
          el("p", {
            class: "fine",
            text: `${resolved.length} 首${totalDuration ? ` · 总时长 ${fmtDuration(totalDuration)}` : ""} · 创建于 ${(playlist.createdAt || "").slice(0, 10)}${isLikedPlaylist(playlist) ? " · 在曲库或播放条点 ♥ 会自动收进来" : ""}`,
          })
        )
      ),
      el(
        "div",
        { class: "pl-head-actions" },
        el(
          "button",
          {
            class: "btn btn-primary",
            type: "button",
            disabled: !playable.length,
            onclick: () => playPlaylist(playlist.id),
          },
          icon("play"),
          "播放全部"
        ),
        el(
          "button",
          { class: "btn btn-ghost", type: "button", onclick: () => openSongPicker(playlist.id) },
          icon("plus"),
          "添加歌曲"
        ),
        el("button", { class: "btn btn-ghost", type: "button", title: "重命名歌单", onclick: () => openPlaylistNameDialog({ playlist }) }, "重命名"),
        el("button", { class: "btn btn-ghost", type: "button", title: "删除这个歌单", onclick: () => confirmDeletePlaylist(playlist.id) }, "删除")
      )
    )
  );

  if (!resolved.length) {
    const likedEmpty = isLikedPlaylist(playlist);
    main.append(
      el(
        "div",
        { class: "playlist-empty is-inline" },
        el("h3", { text: likedEmpty ? "还没有喜欢的歌" : "这个歌单还是空的" }),
        el("p", { text: likedEmpty ? "在曲库或正在播放栏点一下 ♥，喜欢的歌会自动收进来。" : "点「添加歌曲」从曲库里挑选；也可以在曲库每一行点＋直接加进来。" }),
        likedEmpty ? null : el("button", { class: "btn btn-primary", type: "button", onclick: () => openSongPicker(playlist.id) }, icon("plus"), "添加歌曲")
      )
    );
    return;
  }

  const list = el("div", { class: "pl-track-list" });
  resolved.forEach(({ entry, song }, index) => {
    const title = song?.title || entry.title || "未知歌曲";
    const artist = song?.artist_text || entry.artist || "";
    const playing = Boolean(playingKey) && playingKey === entry.key;
    const row = el("div", { class: `pl-track${playing ? " is-playing" : ""}${song ? "" : " is-missing"}`, dataset: { key: entry.key } });
    const mainButton = el(
      "button",
      {
        type: "button",
        class: "pl-track-main",
        disabled: !song,
        title: song ? `播放 ${title}` : "这首歌已不在曲库",
        onclick: () => playPlaylist(playlist.id, entry.key),
      },
      el("span", { class: "pl-index" }, playing ? icon("wave") : String(index + 1)),
      song ? plCover(song) : el("span", { class: "pl-cover cover-fallback" }, icon("music")),
      el(
        "span",
        { class: "pl-track-text" },
        el("strong", { text: title, title }),
        el("small", { text: song ? artist || "未知艺术家" : "已不在曲库，可移除" })
      ),
      el("span", { class: "pl-duration mono", text: song?.duration ? fmtDuration(song.duration) : "--:--" })
    );
    const removeButton = el(
      "button",
      {
        type: "button",
        class: "icon-btn pl-remove",
        title: "从歌单移除",
        "aria-label": `从歌单移除 ${title}`,
        onclick: () => {
          removeKeysFromPlaylist(playlist.id, [entry.key]);
          toast("已从歌单移除", title, "info", 1600);
        },
      },
      icon("close")
    );
    row.append(mainButton, removeButton);
    list.append(row);
  });
  main.append(list);
}

function initPlaylists() {
  loadPlaylists();
  document.addEventListener("click", (event) => {
    if (event.target.closest("#newPlaylistBtn")) openPlaylistNameDialog();
  });
}
