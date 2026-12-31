/* 本地文件夹曲库。
   桌面版（window.musicDock.pickFolder 存在）：只引用原文件夹——后端扫描标签、封面与同名 .lrc
   写入索引库，音频留在原处不复制；播放、改标签直接读写原文件。
   浏览器版：沿用 IndexedDB 复制副本的老方案（浏览器拿不到原文件路径，只能存副本）。 */
(function () {
  const DB_NAME = "musicdock-local";
  const DB_VERSION = 1;
  const META_STORE = "songs";
  const FILE_STORE = "files";
  const AUDIO_RE = /\.(mp3|flac|m4a|aac|wav|ogg|oga|opus|wma|ape|alac|aiff?)$/i;
  const LOSSLESS_EXT = /^(flac|wav|ape|alac|aiff?)$/i;

  function qualityFor(ext, raw) {
    if (LOSSLESS_EXT.test(String(ext || ""))) return "flac";
    return raw || "320k";
  }

  let dbPromise = null;
  let rootsCache = [];

  /* ---------- 桌面版：引用模式（不复制音频） ---------- */

  function isReference() {
    return Boolean(window.musicDock && typeof window.musicDock.pickFolder === "function");
  }

  function roots() {
    return rootsCache.slice();
  }

  async function refRequest(url, options = {}) {
    let response;
    try {
      response = await fetch(url, {
        headers: { "Content-Type": "application/json", ...(options.headers || {}) },
        ...options,
      });
    } catch {
      throw new Error("无法连接到音乐坞本地服务");
    }
    let payload = {};
    try { payload = await response.json(); } catch { payload = {}; }
    if (!response.ok) {
      if (response.status === 404 && /无此操作|接口不存在/.test(payload?.detail || "")) {
        throw new Error("当前运行的后端不支持本地引用，请使用 Windows 桌面版。");
      }
      throw new Error(payload?.detail || `请求失败（${response.status}）`);
    }
    return payload;
  }

  function refNormalize(raw) {
    if (!raw || !raw.id) return null;
    const artist = String(raw.artist || "").trim();
    return {
      kind: "localfile",
      id: String(raw.id),
      fingerprint: raw.fingerprint || "",
      relPath: raw.relPath || raw.name || "",
      folder: raw.folder || "",
      root: raw.root || "",
      path: raw.path || "",
      name: raw.name || "",
      ext: raw.ext || "",
      size: Number(raw.size) || 0,
      lastModified: Number(raw.lastModified) || 0,
      title: raw.title || raw.name || "",
      artist,
      artists: Array.isArray(raw.artists) ? raw.artists : artist ? [artist] : [],
      artist_text: raw.artist_text || artist || "未知艺术家",
      album: raw.album || "",
      duration: Number(raw.duration) || 0,
      quality: qualityFor(raw.ext, raw.quality),
      lrc: raw.lrc || "",
      lrcTranslated: raw.lrcTranslated || "",
      lyricSource: raw.lyricSource || "",
      cover: raw.cover || "",
      cover_url: raw.cover_url || "",
      src: raw.src || "",
      addedAt: raw.addedAt || "",
      source: "localfolder",
      exists: raw.exists !== false,
      tagState: raw.tagState || "",
    };
  }

  async function refList() {
    const data = await refRequest("api/localref");
    const tracks = Array.isArray(data?.tracks) ? data.tracks.map(refNormalize).filter(Boolean) : [];
    rootsCache = Array.isArray(data?.folders) ? data.folders : [];
    return tracks;
  }

  function openDb() {
    if (!("indexedDB" in window)) return Promise.reject(new Error("当前环境不支持本地索引存储"));
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE, { keyPath: "id" });
          if (!db.objectStoreNames.contains(FILE_STORE)) db.createObjectStore(FILE_STORE);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => { dbPromise = null; reject(request.error || new Error("无法打开本地索引库")); };
        request.onblocked = () => { dbPromise = null; reject(new Error("本地索引库被其它窗口占用，请关闭其它音乐坞窗口后重试")); };
      });
    }
    return dbPromise;
  }

  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("本地索引读写失败"));
    });
  }

  function openStore(name, mode) {
    return openDb().then((db) => db.transaction(name, mode).objectStore(name));
  }

  let memoryMetas = null;

  function normalizeMeta(raw) {
    if (!raw || typeof raw !== "object" || !raw.id) return null;
    return {
      kind: "localfile",
      id: raw.id,
      fingerprint: raw.fingerprint || "",
      relPath: raw.relPath || raw.name || "",
      folder: raw.folder || "本地文件夹",
      name: raw.name || "",
      ext: raw.ext || "",
      size: Number(raw.size) || 0,
      lastModified: Number(raw.lastModified) || 0,
      title: raw.title || "",
      artist: raw.artist || "",
      artists: Array.isArray(raw.artists) ? raw.artists : raw.artist ? [raw.artist] : [],
      artist_text: raw.artist_text || raw.artist || "未知艺术家",
      album: raw.album || "",
      duration: Number(raw.duration) || 0,
      quality: qualityFor(raw.ext, raw.quality),
      lrc: raw.lrc || "",
      lrcTranslated: raw.lrcTranslated || "",
      lyricSource: raw.lyricSource || "",
      cover: raw.cover || "",
      addedAt: raw.addedAt || new Date().toISOString(),
      source: "localfolder",
      cover_url: raw.cover || "",
      exists: true,
    };
  }

  async function allMeta() {
    if (isReference()) return refList();
    try {
      const store = await openStore(META_STORE, "readonly");
      const rows = await requestResult(store.getAll());
      memoryMetas = rows.map(normalizeMeta).filter(Boolean);
      memoryMetas.sort((a, b) => String(b.addedAt).localeCompare(String(a.addedAt)));
      return memoryMetas;
    } catch (error) {
      if (memoryMetas) return memoryMetas;
      throw error;
    }
  }

  async function getFile(id) {
    const store = await openStore(FILE_STORE, "readonly");
    const file = await requestResult(store.get(id));
    return file || null;
  }

  async function remove(ids) {
    const list = Array.isArray(ids) ? ids : [ids];
    if (isReference()) {
      await refRequest("api/localref/remove", { method: "POST", body: JSON.stringify({ ids: list }) });
      if (memoryMetas) memoryMetas = memoryMetas.filter((item) => !list.includes(item.id));
      return;
    }
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction([META_STORE, FILE_STORE], "readwrite");
      for (const id of list) {
        tx.objectStore(META_STORE).delete(id);
        tx.objectStore(FILE_STORE).delete(id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("移除失败"));
      tx.onabort = () => reject(tx.error || new Error("移除失败"));
    });
    if (memoryMetas) memoryMetas = memoryMetas.filter((item) => !list.includes(item.id));
  }

  async function clearAll() {
    if (isReference()) return;
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction([META_STORE, FILE_STORE], "readwrite");
      tx.objectStore(META_STORE).clear();
      tx.objectStore(FILE_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("清空失败"));
    });
    memoryMetas = [];
  }

  /* ---------- 轻量标签解析（ID3v2.2/2.3/2.4 与 FLAC） ---------- */

  function ascii(bytes, start, length) {
    let out = "";
    for (let i = start; i < start + length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function synchsafe(bytes, offset) {
    return ((bytes[offset] & 0x7f) << 21) | ((bytes[offset + 1] & 0x7f) << 14) |
      ((bytes[offset + 2] & 0x7f) << 7) | (bytes[offset + 3] & 0x7f);
  }

  function decodeLegacy(bytes) {
    try {
      const gb = new TextDecoder("gb18030", { fatal: true }).decode(bytes);
      if (/[\u4e00-\u9fff]/.test(gb)) return gb.replace(/\0+$/g, "");
    } catch { /* 不是 GBK 就按 Latin-1 */ }
    return new TextDecoder("windows-1252").decode(bytes).replace(/\0+$/g, "");
  }

  function decodeText(bytes, encoding) {
    if (!bytes.length) return "";
    if (encoding === 1) {
      let label = "utf-16le";
      let start = 0;
      if (bytes.length >= 2) {
        if (bytes[0] === 0xff && bytes[1] === 0xfe) start = 2;
        else if (bytes[0] === 0xfe && bytes[1] === 0xff) { label = "utf-16be"; start = 2; }
        else if (bytes[0] === 0 && bytes[1] !== 0) label = "utf-16be";
      }
      try { return new TextDecoder(label).decode(bytes.subarray(start)).replace(/\0+$/g, "").trim(); } catch { return ""; }
    }
    if (encoding === 2) {
      try { return new TextDecoder("utf-16be").decode(bytes).replace(/\0+$/g, "").trim(); } catch { return ""; }
    }
    if (encoding === 3) {
      try { return new TextDecoder("utf-8").decode(bytes).replace(/\0+$/g, "").trim(); } catch { return ""; }
    }
    return decodeLegacy(bytes).trim();
  }

  function imageMime(bytes) {
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
    if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
    if (bytes.length >= 6 && ascii(bytes, 0, 3) === "GIF") return "image/gif";
    return "";
  }

  function toBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function imageDataUrl(bytes) {
    if (!bytes || !bytes.length || bytes.length > 2.5 * 1024 * 1024) return "";
    const mime = imageMime(bytes);
    if (!mime) return "";
    try { return `data:${mime};base64,${toBase64(bytes)}`; } catch { return ""; }
  }

  // 找 encoding=1/2 时双字节结尾的终止符；其它编码单字节 0。
  function findTerminator(bytes, start, encoding) {
    if (encoding === 1 || encoding === 2) {
      for (let i = start; i + 1 < bytes.length; i += 2) {
        if (bytes[i] === 0 && bytes[i + 1] === 0) return { index: i, length: 2 };
      }
      return { index: bytes.length, length: 2 };
    }
    for (let i = start; i < bytes.length; i++) {
      if (bytes[i] === 0) return { index: i, length: 1 };
    }
    return { index: bytes.length, length: 1 };
  }

  function applyFrame(id, bytes, out) {
    if (!bytes.length) return;
    if (id === "TIT2" || id === "TT2") { out.title = decodeText(bytes.subarray(1), bytes[0]) || out.title; return; }
    if (id === "TPE1" || id === "TP1") {
      const text = decodeText(bytes.subarray(1), bytes[0]);
      if (text && !out.artist) out.artist = text.replace(/\0/g, " / ");
      return;
    }
    if (id === "TALB" || id === "TAL") { out.album = decodeText(bytes.subarray(1), bytes[0]) || out.album; return; }
    if (id === "USLT" || id === "ULT") {
      if (bytes.length < 4) return;
      const encoding = bytes[0];
      const desc = findTerminator(bytes, 4, encoding);
      const text = decodeText(bytes.subarray(desc.index + desc.length), encoding);
      if (text && !out.lrc) out.lrc = text;
      return;
    }
    if (id === "APIC" || id === "PIC") {
      if (out.cover || bytes.length < 8) return;
      const encoding = bytes[0];
      let pos = 1;
      if (id === "PIC") {
        pos += 3; // 3 字符图片格式
      } else {
        const mimeEnd = findTerminator(bytes, pos, 0);
        pos = mimeEnd.index + 1;
      }
      if (pos >= bytes.length) return;
      pos += 1; // picture type
      const desc = findTerminator(bytes, pos, encoding);
      pos = desc.index + desc.length;
      if (pos >= bytes.length) return;
      const data = bytes.subarray(pos);
      out.cover = imageDataUrl(data);
    }
  }

  function parseId3(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 10 || ascii(bytes, 0, 3) !== "ID3") return {};
    const version = bytes[3];
    const flags = bytes[5];
    const size = synchsafe(bytes, 6);
    let pos = 10;
    if (flags & 0x40) {
      // ID3v2.4 的扩展头长度含自身 4 字节；2.2/2.3 的长度不含这 4 字节。
      if (version === 4) pos += synchsafe(bytes, pos);
      else pos += 4 + ((bytes[pos] << 24) | (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3]);
    }
    const end = Math.min(bytes.length, 10 + size);
    const out = {};
    while (pos + 6 <= end) {
      if (bytes[pos] === 0) break;
      let id, frameSize, headerSize;
      if (version === 2) {
        id = ascii(bytes, pos, 3);
        frameSize = (bytes[pos + 3] << 16) | (bytes[pos + 4] << 8) | bytes[pos + 5];
        headerSize = 6;
      } else {
        id = ascii(bytes, pos, 4);
        frameSize = version === 4 ? synchsafe(bytes, pos + 4) : ((bytes[pos + 4] << 24) | (bytes[pos + 5] << 16) | (bytes[pos + 6] << 8) | bytes[pos + 7]);
        headerSize = 10;
      }
      if (!/^[A-Z0-9]{3,4}$/.test(id) || frameSize <= 0) break;
      const bodyStart = pos + headerSize;
      if (bodyStart >= bytes.length) break;
      const body = bytes.subarray(bodyStart, Math.min(bodyStart + frameSize, bytes.length));
      try { applyFrame(id, body, out); } catch { /* 单帧损坏不影响其它标签 */ }
      pos = bodyStart + frameSize;
      if (out.title && out.artist && out.album && out.cover && out.lrc) break;
    }
    return out;
  }

  function parseFlac(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 8 || ascii(bytes, 0, 4) !== "fLaC") return {};
    const out = {};
    let pos = 4;
    const view = new DataView(buffer);
    while (pos + 4 <= bytes.length) {
      const header = bytes[pos];
      const last = Boolean(header & 0x80);
      const type = header & 0x7f;
      const size = (bytes[pos + 1] << 16) | (bytes[pos + 2] << 8) | bytes[pos + 3];
      const start = pos + 4;
      const end = Math.min(start + size, bytes.length);
      if (type === 4) {
        try {
          let p = start;
          const vendor = view.getUint32(p, true); p += 4 + vendor;
          const count = view.getUint32(p, true); p += 4;
          for (let i = 0; i < count && p + 4 <= end; i++) {
            const len = view.getUint32(p, true); p += 4;
            if (p + len > end) break;
            const line = new TextDecoder("utf-8").decode(bytes.subarray(p, p + len));
            p += len;
            const eq = line.indexOf("=");
            if (eq < 0) continue;
            const key = line.slice(0, eq).toUpperCase();
            const value = line.slice(eq + 1).trim();
            if (key === "TITLE" && !out.title) out.title = value;
            else if (key === "ARTIST" && value) out.artist = out.artist ? `${out.artist} / ${value}` : value;
            else if (key === "ALBUM" && !out.album) out.album = value;
            else if ((key === "LYRICS" || key === "UNSYNCEDLYRICS") && !out.lrc) out.lrc = value;
          }
        } catch { /* 注释块异常忽略 */ }
      } else if (type === 6) {
        try {
          let p = start;
          p += 4; // picture type
          const mimeLen = view.getUint32(p); p += 4 + mimeLen;
          const descLen = view.getUint32(p); p += 4;
          p += descLen + 16; // width/height/depth/colors
          const dataLen = view.getUint32(p); p += 4;
          if (dataLen > 0 && p + dataLen <= end && !out.cover) {
            out.cover = imageDataUrl(bytes.subarray(p, p + Math.min(dataLen, 2.5 * 1024 * 1024)));
          }
        } catch { /* 封面块异常忽略 */ }
      }
      if (last) break;
      pos = start + size;
    }
    return out;
  }

  function parseId3v1(buffer) {
    const bytes = new Uint8Array(buffer);
    if (bytes.length < 128 || ascii(bytes, bytes.length - 128, 3) !== "TAG") return {};
    const base = bytes.length - 128;
    const title = decodeLegacy(bytes.subarray(base + 3, base + 33)).trim();
    const artist = decodeLegacy(bytes.subarray(base + 33, base + 63)).trim();
    return { title, artist };
  }

  async function readTags(file) {
    try {
      const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
      let prefixLength = 10;
      if (ascii(head, 0, 3) === "ID3" && head.length >= 10) {
        const tagSize = synchsafe(head, 6);
        prefixLength = Math.min(Math.max(10 + tagSize + 32, 10), 16 * 1024 * 1024, file.size);
      } else if (ascii(head, 0, 4) === "fLaC") {
        prefixLength = Math.min(4 * 1024 * 1024, file.size);
      } else {
        prefixLength = Math.min(512 * 1024, file.size);
      }
      const buffer = await file.slice(0, prefixLength).arrayBuffer();
      const bytes = new Uint8Array(buffer);
      let tags = {};
      if (bytes.length >= 3 && ascii(bytes, 0, 3) === "ID3") tags = parseId3(buffer);
      else if (bytes.length >= 4 && ascii(bytes, 0, 4) === "fLaC") tags = parseFlac(buffer);
      if (!tags.title || !tags.artist) {
        try {
          if (file.size > 128) {
            const tail = await file.slice(file.size - 128).arrayBuffer();
            const v1 = parseId3v1(tail);
            tags.title = tags.title || v1.title || "";
            tags.artist = tags.artist || v1.artist || "";
          }
        } catch { /* ID3v1 可缺省 */ }
      }
      return tags;
    } catch {
      return {};
    }
  }

  function guessFromName(fileName) {
    let stem = fileName.replace(/\.[^.]+$/, "").trim();
    stem = stem.replace(/^\d{1,3}[.\-_\s]+(?=\S)/, "").trim() || stem;
    const parts = stem.split(/\s+-\s+|\s*—\s*/);
    if (parts.length >= 2) {
      const artist = parts.shift().trim();
      return { artist, title: parts.join(" - ").trim() || stem };
    }
    return { artist: "", title: stem };
  }

  function fingerprintOf(file, relPath) {
    return `${relPath}:${file.size}:${file.lastModified || 0}`;
  }

  function idOf(fingerprint) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < fingerprint.length; i++) {
      hash ^= fingerprint.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    let second = 0x9747b28c;
    for (let i = fingerprint.length - 1; i >= 0; i--) {
      second ^= fingerprint.charCodeAt(i);
      second = Math.imul(second, 0x5bd1e995);
    }
    return `lf${(hash >>> 0).toString(36)}${(second >>> 0).toString(36)}`;
  }

  async function readLrcText(file) {
    try {
      const buffer = await file.arrayBuffer();
      let text = new TextDecoder("utf-8").decode(buffer);
      if (text.includes("\uFFFD")) {
        try { text = new TextDecoder("gb18030").decode(buffer); } catch { /* 保留原文 */ }
      }
      return text.replace(/^\uFEFF/, "");
    } catch {
      return "";
    }
  }

  function probeDuration(file) {
    return new Promise((resolve) => {
      let settled = false;
      const url = URL.createObjectURL(file);
      const audio = new Audio();
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        audio.onloadedmetadata = audio.onerror = null;
        try { audio.removeAttribute("src"); audio.load(); } catch { /* 忽略 */ }
        URL.revokeObjectURL(url);
        resolve(Number.isFinite(value) && value > 0 ? Math.round(value) : 0);
      };
      const timer = setTimeout(() => finish(0), 2600);
      audio.preload = "metadata";
      audio.onloadedmetadata = () => finish(audio.duration);
      audio.onerror = () => finish(0);
      audio.src = url;
    });
  }

  async function mapLimit(items, limit, worker) {
    let cursor = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        try { await worker(items[index], index); } catch { /* 单文件失败不中断整批 */ }
      }
    });
    await Promise.all(runners);
  }

  async function scanFiles(fileList, { onProgress, rescanFolder = "", shouldCancel = null } = {}) {
    const files = Array.from(fileList || []);
    const cancelled = () => Boolean(shouldCancel && shouldCancel());
    const relOf = (file) => (file.webkitRelativePath || file.name || "").replace(/\\/g, "/");
    const lrcMap = new Map();
    for (const file of files) {
      if (!/\.lrc$/i.test(file.name)) continue;
      const rel = relOf(file);
      const slash = rel.lastIndexOf("/");
      const dir = slash >= 0 ? rel.slice(0, slash).toLowerCase() : "";
      const stem = file.name.replace(/\.lrc$/i, "").toLowerCase();
      lrcMap.set(`${dir}/${stem}`, file);
    }
    const audio = files.filter((file) => AUDIO_RE.test(file.name));
    const allExisting = await allMeta();
    const existing = new Map(allExisting.map((meta) => [meta.fingerprint, meta]));
    const rescan = Boolean(rescanFolder);
    const folderExisting = rescan
      ? new Map(allExisting.filter((meta) => meta.folder === rescanFolder).map((meta) => [meta.relPath, meta]))
      : new Map();
    const scannedRoot = files.length ? relOf(files[0]).split("/")[0] : "";
    const relSeen = new Set();
    const seen = new Set();
    const fresh = [];
    let skipped = 0;
    for (const file of audio) {
      const relPath = relOf(file);
      const fp = fingerprintOf(file, relPath);
      if (rescan) relSeen.add(relPath);
      if (existing.has(fp) || seen.has(fp)) { skipped += 1; continue; }
      seen.add(fp);
      fresh.push({ file, fp, relPath, replace: folderExisting.get(relPath) || null });
    }
    const result = {
      added: [],
      updated: [],
      removed: 0,
      skipped,
      total: audio.length,
      failed: 0,
      failedItems: [],
      folders: new Set(),
      cancelled: false,
    };

    const pruneStale = async () => {
      if (!rescan || scannedRoot !== rescanFolder) return 0;
      const stale = [...folderExisting.values()]
        .filter((meta) => !relSeen.has(meta.relPath))
        .map((meta) => meta.id);
      if (!stale.length) return 0;
      await remove(stale);
      return stale.length;
    };

    if (cancelled()) {
      result.cancelled = true;
      return result;
    }

    let done = 0;
    const pending = [];
    await mapLimit(fresh, 4, async ({ file, fp, relPath, replace }) => {
      if (cancelled()) return;
      try {
        const slash = relPath.lastIndexOf("/");
        const dir = slash >= 0 ? relPath.slice(0, slash) : "";
        const folder = relPath.includes("/") ? relPath.split("/")[0] : "所选文件";
        const stem = file.name.replace(/\.[^.]+$/, "");
        const ext = (file.name.match(/\.([^.]+)$/)?.[1] || "").toLowerCase();
        const id = replace ? replace.id : idOf(fp);
        const tags = await readTags(file);
        const guessed = guessFromName(file.name);
        const artist = (tags.artist || guessed.artist || "").trim();
        const title = (tags.title || guessed.title || stem).trim();
        let lrc = tags.lrc || "";
        const lrcFile = lrcMap.get(`${dir.toLowerCase()}/${stem.toLowerCase()}`);
        if (lrcFile) lrc = await readLrcText(lrcFile) || lrc;
        const duration = await probeDuration(file);
        if (cancelled()) return;
        const meta = normalizeMeta({
          id,
          fingerprint: fp,
          relPath,
          folder,
          name: file.name,
          ext,
          size: file.size,
          lastModified: file.lastModified || 0,
          title,
          artist,
          artists: artist ? artist.split(/\s*[/、]\s*/).filter(Boolean) : [],
          artist_text: artist || "未知艺术家",
          album: tags.album || "",
          duration,
          quality: qualityFor(ext),
          lrc,
          cover: tags.cover || "",
          addedAt: replace?.addedAt || new Date().toISOString(),
        });
        pending.push({ meta, file, replace });
      } catch (error) {
        result.failed += 1;
        if (result.failedItems.length < 40) {
          result.failedItems.push({ name: file.name, reason: error?.message || "读取失败" });
        }
      } finally {
        done += 1;
        if (onProgress) {
          try { onProgress(done, fresh.length, file.name, skipped + result.failed); } catch { /* 回调失败忽略 */ }
        }
      }
    });

    result.cancelled = cancelled();

    if (pending.length) {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction([META_STORE, FILE_STORE], "readwrite");
        const metaStore = tx.objectStore(META_STORE);
        const fileStore = tx.objectStore(FILE_STORE);
        for (const { meta, file, replace } of pending) {
          metaStore.put(meta);
          fileStore.put(file, meta.id);
          if (replace) result.updated.push(meta);
          else result.added.push(meta);
          result.folders.add(meta.folder);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error("写入本地索引失败，可能是存储空间不足"));
        tx.onabort = () => reject(tx.error || new Error("写入本地索引被中止，可能是存储空间不足"));
      });
    }

    memoryMetas = null;
    if (!result.cancelled) result.removed = await pruneStale();
    memoryMetas = null;
    return result;
  }

  async function updateLyrics(id, lrc, translated = "", source = "") {
    if (!id || !String(lrc || "").trim()) return null;
    if (isReference()) {
      const raw = await refRequest(`api/localref/${encodeURIComponent(id)}/lyrics`, {
        method: "POST",
        body: JSON.stringify({ lrc, translated, source }),
      });
      return refNormalize(raw);
    }
    const db = await openDb();
    let updated = null;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(META_STORE, "readwrite");
      const store = tx.objectStore(META_STORE);
      const request = store.get(id);
      request.onerror = () => reject(request.error || new Error("读取本地索引失败"));
      request.onsuccess = () => {
        const current = normalizeMeta(request.result);
        if (!current) return;
        updated = normalizeMeta({
          ...current,
          lrc,
          lrcTranslated: translated,
          lyricSource: source,
        });
        store.put(updated);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("保存歌词失败"));
      tx.onabort = () => reject(tx.error || new Error("保存歌词失败"));
    });
    if (updated) memoryMetas = null;
    return updated;
  }

  /* 标签编辑后写回：替换 IndexedDB 里的音频副本并合并新的元数据。 */
  async function replaceFile(id, file, patch = {}) {
    if (!id || !file) return null;
    const db = await openDb();
    let updated = null;
    await new Promise((resolve, reject) => {
      const tx = db.transaction([META_STORE, FILE_STORE], "readwrite");
      const metaStore = tx.objectStore(META_STORE);
      const fileStore = tx.objectStore(FILE_STORE);
      const request = metaStore.get(id);
      request.onerror = () => reject(request.error || new Error("读取本地索引失败"));
      request.onsuccess = () => {
        const current = normalizeMeta(request.result);
        if (!current) return;
        updated = normalizeMeta({
          ...current,
          ...patch,
          name: file.name || current.name,
          ext: (file.name?.match(/\.([^.]+)$/)?.[1] || current.ext || "").toLowerCase(),
          size: file.size,
          lastModified: file.lastModified || current.lastModified,
        });
        metaStore.put(updated);
        fileStore.put(file, id);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("保存标签失败，可能是存储空间不足"));
      tx.onabort = () => reject(tx.error || new Error("保存标签失败，可能是存储空间不足"));
    });
    if (updated) memoryMetas = null;
    return updated;
  }

  async function storageEstimate() {
    try {
      if (navigator.storage?.estimate) {
        const estimate = await navigator.storage.estimate();
        return { usage: estimate.usage || 0, quota: estimate.quota || 0 };
      }
    } catch { /* 忽略 */ }
    return null;
  }

  /* ---------- 桌面版引用模式的其它操作 ---------- */

  async function importRoot(path) {
    return refRequest("api/localref/import", { method: "POST", body: JSON.stringify({ path }) });
  }

  async function removeRoot(root) {
    return refRequest("api/localref/remove", { method: "POST", body: JSON.stringify({ root }) });
  }

  async function openRoot(path) {
    return refRequest("api/localref/open-root", { method: "POST", body: JSON.stringify({ path }) });
  }

  async function reveal(id) {
    return refRequest(`api/localref/${encodeURIComponent(id)}/reveal`, { method: "POST", body: "{}" });
  }

  async function readTagsRef(id) {
    return refRequest(`api/localref/${encodeURIComponent(id)}/tags`);
  }

  async function saveTags(id, fields) {
    const raw = await refRequest(`api/localref/${encodeURIComponent(id)}/tags`, {
      method: "POST",
      body: JSON.stringify({ ...fields, save_lrc: true }),
    });
    return refNormalize(raw);
  }

  async function reloadTags(id) {
    const raw = await refRequest(`api/localref/${encodeURIComponent(id)}/refresh-tags`, {
      method: "POST",
      body: "{}",
    });
    return refNormalize(raw);
  }

  async function musicTag(id) {
    return refRequest(`api/localref/${encodeURIComponent(id)}/musictag`, { method: "POST", body: "{}" });
  }

  async function musicTagBatch(ids) {
    const list = (Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean);
    return refRequest("api/localref/musictag", { method: "POST", body: JSON.stringify({ ids: list }) });
  }

  async function reloadChanged(ids, force = false) {
    const list = (Array.isArray(ids) ? ids : [ids]).map(String).filter(Boolean);
    const raw = await refRequest("api/localref/reload-changed", {
      method: "POST",
      body: JSON.stringify({ ids: list, force: Boolean(force) }),
    });
    return {
      updated: Array.isArray(raw?.updated) ? raw.updated.map(refNormalize).filter(Boolean) : [],
      checked: Number(raw?.checked) || 0,
      running: raw?.running === true,
    };
  }

  async function musicTagAvailable() {
    try {
      const response = await fetch("api/musictag", { headers: { "Content-Type": "application/json" } });
      if (!response.ok) return false;
      const payload = await response.json().catch(() => ({}));
      return Boolean(payload?.available);
    } catch {
      return false;
    }
  }

  async function cacheInfo() {
    return refRequest("api/localref/cache");
  }

  async function clearCache() {
    return refRequest("api/localref/cache-clear", { method: "POST", body: "{}" });
  }

  /* ---------- 旧版副本（IndexedDB）探测与清理 ---------- */

  function openLegacyDb() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) return resolve(null);
      let request;
      try { request = indexedDB.open(DB_NAME); } catch { return resolve(null); }
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("无法打开旧版本地索引"));
      request.onblocked = () => reject(new Error("旧版本地索引被其它窗口占用"));
    });
  }

  function deleteLegacyDb() {
    return new Promise((resolve) => {
      if (!("indexedDB" in window)) return resolve();
      if (dbPromise) { dbPromise.then((db) => db.close()).catch(() => {}); dbPromise = null; }
      let request;
      try { request = indexedDB.deleteDatabase(DB_NAME); } catch { return resolve(); }
      request.onsuccess = () => { memoryMetas = null; resolve(); };
      request.onerror = () => resolve();
      request.onblocked = () => resolve();
    });
  }

  async function legacySummary() {
    if (!("indexedDB" in window)) return { count: 0, size: 0 };
    try {
      if (typeof indexedDB.databases === "function") {
        const list = await indexedDB.databases();
        if (!list.some((entry) => entry && entry.name === DB_NAME)) return { count: 0, size: 0 };
      }
    } catch { /* 不支持枚举时继续尝试打开 */ }
    let db = null;
    try {
      db = await openLegacyDb();
      if (!db || !db.objectStoreNames.contains(META_STORE)) return { count: 0, size: 0 };
      const rows = await requestResult(db.transaction(META_STORE, "readonly").objectStore(META_STORE).getAll());
      let size = 0;
      for (const meta of rows) size += Number(meta?.size) || 0;
      return { count: rows.length, size };
    } catch {
      return { count: 0, size: 0 };
    } finally {
      try { db?.close(); } catch { /* 忽略 */ }
    }
  }

  /** 按原文件夹关联后，删除旧版 IndexedDB 里已匹配上的副本；全部匹配时连库一起删掉。 */
  async function legacyMatchClean(refTracks) {
    if (!("indexedDB" in window)) return { matched: 0, freed: 0, remaining: 0 };
    let db = null;
    let closed = false;
    try {
      db = await openLegacyDb();
      if (!db || !db.objectStoreNames.contains(META_STORE)) return { matched: 0, freed: 0, remaining: 0 };
      const rows = await requestResult(db.transaction(META_STORE, "readonly").objectStore(META_STORE).getAll());
      if (!rows.length) return { matched: 0, freed: 0, remaining: 0 };
      const byRel = new Map();
      const byNameSize = new Map();
      for (const track of refTracks || []) {
        const rel = String(track.relPath || "");
        const rootName = String(track.folder || "");
        if (rel) {
          byRel.set(`${rootName}/${rel}`.toLowerCase(), track);
          byRel.set(rel.toLowerCase(), track);
        }
        const key = `${String(track.name || "").toLowerCase()}:${Number(track.size) || 0}`;
        byNameSize.set(key, byNameSize.has(key) ? null : track);
      }
      const matched = [];
      for (const old of rows) {
        const rel = String(old?.relPath || old?.name || "");
        const folder = String(old?.folder || "");
        const candidates = [rel.toLowerCase()];
        if (folder && !rel.toLowerCase().startsWith(`${folder.toLowerCase()}/`)) {
          candidates.push(`${folder}/${rel}`.toLowerCase());
        }
        let hit = null;
        for (const key of candidates) { hit = byRel.get(key); if (hit) break; }
        if (!hit) {
          hit = byNameSize.get(`${String(old?.name || "").toLowerCase()}:${Number(old?.size) || 0}`) || null;
        }
        if (hit) matched.push({ id: old.id, size: Number(old?.size) || 0 });
      }
      if (!matched.length) return { matched: 0, freed: 0, remaining: rows.length };
      const ids = matched.map((entry) => entry.id);
      await new Promise((resolve, reject) => {
        const tx = db.transaction([META_STORE, FILE_STORE], "readwrite");
        for (const id of ids) {
          tx.objectStore(META_STORE).delete(id);
          tx.objectStore(FILE_STORE).delete(id);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error("清理旧副本失败"));
        tx.onabort = () => reject(tx.error || new Error("清理旧副本失败"));
      });
      const remaining = rows.length - matched.length;
      const freed = matched.reduce((sum, entry) => sum + entry.size, 0);
      db.close();
      closed = true;
      if (remaining === 0) await deleteLegacyDb();
      return { matched: matched.length, freed, remaining };
    } finally {
      if (!closed) { try { db?.close(); } catch { /* 忽略 */ } }
    }
  }

  async function legacyClearAll() {
    const before = await legacySummary();
    let db = null;
    try {
      db = await openLegacyDb();
      if (db) {
        const names = [META_STORE, FILE_STORE].filter((name) => db.objectStoreNames.contains(name));
        if (names.length) {
          await new Promise((resolve, reject) => {
            const tx = db.transaction(names, "readwrite");
            for (const name of names) tx.objectStore(name).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error("清理旧副本失败"));
          });
        }
      }
    } finally {
      try { db?.close(); } catch { /* 忽略 */ }
    }
    await deleteLegacyDb();
    return { cleared: before.count, freed: before.size };
  }

  window.LocalFiles = {
    allMeta, getFile, remove, clearAll, scanFiles, storageEstimate, updateLyrics, replaceFile, AUDIO_RE,
    isReference, roots, importRoot, removeRoot, openRoot, reveal,
    readTags: readTagsRef, saveTags, reloadTags, musicTag,
    musicTagBatch, reloadChanged, musicTagAvailable,
    cacheInfo, clearCache,
    legacySummary, legacyMatchClean, legacyClearAll,
  };
})();
