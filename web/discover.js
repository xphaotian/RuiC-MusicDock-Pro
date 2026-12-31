/* 发现页：网易云 / QQ 音乐 / 酷狗的公开榜单。接口由本地后端聚合（/api/charts、/api/chart），
   不需要登录，点开即可试听，也可以直接下载到曲库。 */
const DISCOVER_PREF_KEY = "musicdock.discover.v1";
const DISCOVER_CHART_LIMIT = 30;

const discoverState = {
  groups: null,
  source: "",
  chart: "",
  name: "",
  tracks: [],
  loading: false,
  req: 0,
};

let discoverWindow = null;

function discoverPref() {
  try {
    const saved = JSON.parse(localStorage.getItem(DISCOVER_PREF_KEY) || "null");
    if (saved && typeof saved.source === "string" && typeof saved.chart === "string") return saved;
  } catch { /* 忽略损坏的偏好 */ }
  return null;
}

function saveDiscoverPref() {
  try {
    localStorage.setItem(DISCOVER_PREF_KEY, JSON.stringify({ source: discoverState.source, chart: discoverState.chart }));
  } catch { /* 忽略 */ }
}

function discoverHead() {
  return el(
    "div",
    { class: "result-head" },
    // 与 .track-row 的复选框列对齐；发现页不参与批量勾选，这一列只做占位。
    el("span", { class: "check", "aria-hidden": "true" }),
    el("span", { text: "歌曲" }),
    el("span", { text: "专辑" }),
    el("span", { text: "时长" }),
    el("span", { text: "音质" }),
    el("span", { text: "音源" }),
    el("span", { text: "操作", style: "text-align:right" })
  );
}

function currentDiscoverGroup() {
  return discoverState.groups?.find((group) => group.source === discoverState.source) || discoverState.groups?.[0] || null;
}

function renderDiscoverPickers() {
  const groups = discoverState.groups || [];
  const sourceBox = $("#discSources");
  const hasBridge = Boolean(window.musicDock);
  const loginButton = el(
    "button",
    {
      type: "button",
      class: "disc-source disc-login",
      id: "discoverLoginBtn",
      title: hasBridge ? "打开扫码登录窗口（网易云 / QQ 音乐 / 酷我 / 酷狗 / 5sing）" : "打开平台官网登录，或复制公开歌单链接导入",
      onclick: () => {
        if (typeof window.showAccountsModal === "function") window.showAccountsModal();
        else toast("登录窗口还没准备好", "稍后再试，或到设置页查看账号说明。", "info");
      },
    },
    icon("scan"),
    hasBridge ? "扫码登录" : "官网扫码"
  );
  sourceBox.replaceChildren(
    ...groups.map((group) =>
      el("button", {
        type: "button",
        class: `disc-source${group.source === discoverState.source ? " is-active" : ""}`,
        dataset: { discSource: group.source },
        role: "tab",
        "aria-selected": group.source === discoverState.source ? "true" : "false",
        text: group.name,
      })
    ),
    loginButton
  );
  const group = currentDiscoverGroup();
  const chartBox = $("#discCharts");
  chartBox.replaceChildren(
    ...(group?.charts || []).map((chart) => {
      const title = chart.update ? `${chart.name} · ${chart.update}` : chart.name;
      return el("button", {
        type: "button",
        class: `disc-chart${chart.id === discoverState.chart ? " is-active" : ""}`,
        dataset: { discChart: chart.id },
        title,
        text: chart.name,
      });
    })
  );
}

function discoverMessage(text, retry = false) {
  if (!discoverWindow) return;
  discoverWindow.clear();
  const box = el("div", { class: "disc-state" }, el("p", { text }));
  if (retry) {
    box.append(el("button", { type: "button", class: "btn btn-ghost", text: "重新加载", onclick: () => loadDiscover(true) }));
  }
  $("#discoverList").append(box);
}

function renderDiscoverTracks() {
  const container = $("#discoverList");
  const tracks = discoverState.tracks;
  if (!tracks.length) {
    discoverMessage("这个榜单暂时没有可播放的曲目。", true);
    return;
  }
  discoverWindow.show(tracks, discoverHead);
  $("#discoverSub").textContent = `${discoverState.name || "榜单"} · 共 ${tracks.length} 首 · 数据来自各平台公开榜单`;
}

async function loadDiscoverChart(force = false) {
  if (!discoverState.source || !discoverState.chart) return;
  if (discoverState.loading && !force) return;
  const req = ++discoverState.req;
  discoverState.loading = true;
  const previous = discoverState.tracks;
  if (!previous.length || force) discoverMessage("正在加载榜单…");
  try {
    const payload = await api(
      `api/chart?source=${encodeURIComponent(discoverState.source)}&id=${encodeURIComponent(discoverState.chart)}&limit=${DISCOVER_CHART_LIMIT}`
    );
    if (req !== discoverState.req) return;
    discoverState.tracks = payload.tracks || [];
    discoverState.name = payload.name || "";
    renderDiscoverTracks();
  } catch (error) {
    if (req !== discoverState.req) return;
    discoverState.tracks = [];
    discoverMessage(`榜单加载失败：${error.message || "请稍后再试"}`, true);
  } finally {
    if (req === discoverState.req) discoverState.loading = false;
  }
}

async function loadDiscover(force = false) {
  if (discoverState.loading && !force) return;
  const req = ++discoverState.req;
  discoverState.loading = true;
  if (!discoverState.groups || !discoverState.tracks.length) discoverMessage("正在加载榜单…");
  try {
    if (!discoverState.groups || force) {
      const payload = await api("api/charts");
      if (req !== discoverState.req) return;
      discoverState.groups = payload.groups || [];
    }
    if (!discoverState.groups.length) throw new Error("没有可用的榜单");
    const saved = discoverPref();
    const preferGroup = discoverState.groups.find((group) => group.source === (discoverState.source || saved?.source))
      || discoverState.groups.find((group) => group.source === saved?.source)
      || discoverState.groups[0];
    discoverState.source = preferGroup.source;
    const wanted = discoverState.chart && preferGroup.charts?.some((c) => c.id === discoverState.chart)
      ? discoverState.chart
      : saved?.source === preferGroup.source && preferGroup.charts?.some((c) => c.id === saved.chart)
        ? saved.chart
        : preferGroup.charts?.[0]?.id || "";
    discoverState.chart = wanted;
    discoverState.tracks = [];
    renderDiscoverPickers();
    saveDiscoverPref();
    discoverState.loading = false;
    await loadDiscoverChart(true);
  } catch (error) {
    if (req !== discoverState.req) return;
    discoverState.loading = false;
    discoverMessage(`榜单加载失败：${error.message || "请稍后再试"}`, true);
  }
}

function playDiscoverTrack(track) {
  const list = discoverState.tracks.map((item) => ({ ...item, kind: "preview" }));
  const index = list.findIndex((item) => item.uid === track.uid);
  if (index < 0) return;
  startList(list, index, true);
  refreshDiscoverPlaying();
}

function refreshDiscoverPlaying() {
  if (!discoverWindow) return;
  for (const row of $$("#discoverList .track-row")) {
    row.classList.toggle("is-playing", row.dataset.uid === state.playing?.uid);
  }
}

function openDiscoverView() {
  $("#discoverSub").textContent = "各平台公开榜单，点开就能听、也可以直接下载到曲库。";
  if (!discoverState.groups) loadDiscover();
  else if (state.view === "discover") refreshDiscoverPlaying();
}

function initDiscover() {
  discoverWindow = new SongRows("#discoverList", 69, trackRow, (row, track) => {
    row.classList.toggle("is-playing", state.playing?.uid === track.uid);
  });
  $("#discoverRefresh").addEventListener("click", () => {
    discoverState.groups = null;
    discoverState.tracks = [];
    loadDiscover(true);
  });
  $("#discSources").addEventListener("click", (event) => {
    const button = event.target.closest("[data-disc-source]");
    if (!button) return;
    const source = button.dataset.discSource;
    if (source === discoverState.source) return;
    const group = discoverState.groups?.find((item) => item.source === source);
    if (!group) return;
    discoverState.source = source;
    discoverState.chart = group.charts?.[0]?.id || "";
    discoverState.tracks = [];
    discoverState.name = "";
    saveDiscoverPref();
    renderDiscoverPickers();
    loadDiscoverChart(true);
  });
  $("#discCharts").addEventListener("click", (event) => {
    const button = event.target.closest("[data-disc-chart]");
    if (!button) return;
    const chart = button.dataset.discChart;
    if (chart === discoverState.chart) return;
    discoverState.chart = chart;
    discoverState.tracks = [];
    discoverState.name = "";
    saveDiscoverPref();
    renderDiscoverPickers();
    loadDiscoverChart(true);
  });
  $("#discoverList").addEventListener("click", (event) => {
    const row = event.target.closest(".track-row[data-uid]");
    if (!row) return;
    const track = discoverState.tracks.find((item) => item.uid === row.dataset.uid);
    if (!track) return;
    const action = event.target.closest("[data-act]");
    if (action?.dataset.act === "download") {
      enqueueTracks([track]);
      return;
    }
    if (event.target.closest(".check")) return;
    playDiscoverTrack(track);
  });
}
