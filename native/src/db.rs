use crate::*;
use rusqlite::{Connection, Row, params};
use sources::Track;
use std::collections::{HashMap, HashSet};

pub struct Db {
    db: Connection,
    music: PathBuf,
}
fn field(row: &Row, k: &str) -> String {
    row.get::<_, String>(k).unwrap_or_default()
}
fn row_item(row: &Row) -> rusqlite::Result<V> {
    let path = field(row, "path");
    let artists: V = serde_json::from_str(&field(row, "artists")).unwrap_or(json!([]));
    let mut v = json!({"artists":artists,"artist_text":sources::list(&artists).iter().map(s).collect::<Vec<_>>().join(" / "),"exists":Path::new(&path).is_file(),"lyrics":row.get::<_,i64>("lyrics").unwrap_or(0)!=0});
    for key in [
        "uid",
        "title",
        "album",
        "path",
        "source",
        "source_id",
        "quality",
        "ext",
        "cover_url",
        "created_at",
        "provider",
    ] {
        v[key] = json!(field(row, key));
    }
    for key in ["id", "size", "duration"] {
        v[key] = json!(row.get::<_, i64>(key).unwrap_or(0));
    }
    Ok(v)
}
pub fn home_dir() -> PathBuf {
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home);
    }
    #[cfg(windows)]
    {
        if let Some(profile) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return PathBuf::from(profile);
        }
        if let (Some(drive), Some(path)) =
            (std::env::var_os("HOMEDRIVE"), std::env::var_os("HOMEPATH"))
        {
            let mut combined = drive.to_string_lossy().into_owned();
            combined.push_str(&path.to_string_lossy());
            return PathBuf::from(combined);
        }
    }
    PathBuf::new()
}
pub fn expand(p: &str) -> PathBuf {
    let home = home_dir();
    if p == "~" {
        home
    } else if let Some(suffix) = p.strip_prefix("~/").or_else(|| {
        if cfg!(windows) {
            p.strip_prefix("~\\")
        } else {
            None
        }
    }) {
        home.join(suffix)
    } else {
        PathBuf::from(p)
    }
}
impl Db {
    pub fn open() -> Result<Self> {
        let path = expand(&std::env::var("MUSICDOCK_HOME").unwrap_or("~/.musicdock".into()));
        let music =
            expand(&std::env::var("MUSICDOCK_MUSIC_DIR").unwrap_or("~/Music/MusicDock".into()));
        fs::create_dir_all(&path)?;
        Self::at(&path.join("library.db"), music)
    }
    pub fn at(path: &Path, music: PathBuf) -> Result<Self> {
        let db = Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(10))?;
        db.execute_batch(include_str!("schema.sql"))?;
        // 旧库没有 tag_state 列：补上后首次重新扫描会自动回填（旧值留空，导入时按需重读）。
        let has_tag_state: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM pragma_table_info('local_tracks') WHERE name='tag_state'",
                [],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if has_tag_state == 0 {
            let _ = db.execute(
                "ALTER TABLE local_tracks ADD COLUMN tag_state TEXT NOT NULL DEFAULT ''",
                [],
            );
        }
        for (key, value) in [
            ("save_dir", music.to_str().ok_or("下载目录编码无效")?),
            ("concurrency", "2"),
            ("mirror_enabled", "1"),
            ("quality_pref", "lossless"),
        ] {
            db.execute(
                "INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)",
                [key, value],
            )?;
        }
        Ok(Self { db, music })
    }
    pub fn settings(&self) -> Result<V> {
        let read = |key: &str| {
            self.db
                .query_row("SELECT value FROM settings WHERE key=?", [key], |r| {
                    r.get::<_, String>(0)
                })
        };
        Ok(
            json!({"save_dir":read("save_dir")?,"concurrency":read("concurrency")?.parse::<usize>().unwrap_or(2).clamp(1,4),
            "mirror_enabled":read("mirror_enabled")?=="1","quality_pref":read("quality_pref")?,
            "music_dir":self.music,"version":env!("CARGO_PKG_VERSION")}),
        )
    }
    pub fn update(&mut self, values: &V) -> Result<V> {
        let tx = self.db.transaction()?;
        for key in ["concurrency", "quality_pref", "mirror_enabled", "save_dir"] {
            let v = &values[key];
            if v.is_null() {
                continue;
            }
            let new = match key {
                "save_dir" => {
                    let dir = expand(s(v));
                    if !dir.is_absolute() {
                        return Err("请填写绝对路径".into());
                    }
                    fs::create_dir_all(&dir)?;
                    let probe = dir.join(format!(".musicdock-check-{}", random()));
                    fs::File::create_new(&probe)?;
                    fs::remove_file(probe)?;
                    dir.to_string_lossy().into_owned()
                }
                "concurrency" if matches!(v.as_u64(), Some(1..=4)) => v.to_string(),
                "quality_pref" if matches!(s(v), "standard" | "best" | "lossless") => s(v).into(),
                "mirror_enabled" if v.is_boolean() => {
                    if v == true {
                        "1".into()
                    } else {
                        "0".into()
                    }
                }
                _ => return Err("无效设置".into()),
            };
            tx.execute("UPDATE settings SET value=? WHERE key=?", params![new, key])?;
        }
        tx.commit()?;
        let mut out = self.settings()?;
        out["restart_required"] = json!(!values["concurrency"].is_null());
        Ok(out)
    }
    pub fn stats(&self) -> Result<V> {
        Ok(self.db.query_row(
            "SELECT COUNT(*), COALESCE(SUM(size),0) FROM downloads",
            [],
            |r| Ok(json!({"count":r.get::<_,i64>(0)?,"size":r.get::<_,i64>(1)?})),
        )?)
    }
    pub fn library(&self, query: &str, limit: usize) -> Result<V> {
        let mut st=self.db.prepare("SELECT * FROM downloads WHERE title LIKE ?1 OR artists LIKE ?1 OR album LIKE ?1 ORDER BY datetime(created_at) DESC,id DESC LIMIT ?2")?;
        let rows = st
            .query_map(
                params![format!("%{query}%"), limit.clamp(1, 1000)],
                row_item,
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(json!({"items":rows,"stats":self.stats()?}))
    }
    pub fn item(&self, id: i64) -> Result<V> {
        Ok(self
            .db
            .query_row("SELECT * FROM downloads WHERE id=?", [id], row_item)?)
    }
    /// 标签编辑后同步曲库记录里的歌名、歌手、专辑与歌词标记。
    pub fn update_tags(&self, id: i64, fields: &V) -> Result<V> {
        let item = self.item(id)?;
        let title = fields["title"]
            .as_str()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| s(&item["title"]).to_string());
        let mut artists: Vec<String> = match fields["artist"].as_str() {
            Some(artist) => artist
                .split(['/', '、', ';', '；'])
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(str::to_string)
                .collect(),
            None => item["artists"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect(),
        };
        if artists.is_empty() {
            artists.push("未知艺术家".into());
        }
        let album = match fields["album"].as_str() {
            Some(album) => album.trim().to_string(),
            None => s(&item["album"]).to_string(),
        };
        let has_lyrics = fields["lyrics"]
            .as_str()
            .map(|text| !text.trim().is_empty())
            .unwrap_or_else(|| item["lyrics"] == true);
        self.db.execute(
            "UPDATE downloads SET title=?, artists=?, album=?, lyrics=? WHERE id=?",
            params![title, json!(artists).to_string(), album, i64::from(has_lyrics), id],
        )?;
        self.item(id)
    }
    pub fn delete(&self, id: i64, files: bool) -> Result<V> {
        let item = self.item(id)?;
        let path = Path::new(s(&item["path"]));
        if files && path.is_file() && media::audio_mime(path).is_some() {
            fs::remove_file(path)?;
            for ext in ["lrc", "jpg", "jpeg", "png", "webp", "gif"] {
                let _ = fs::remove_file(path.with_extension(ext));
            }
        }
        self.db.execute("DELETE FROM downloads WHERE id=?", [id])?;
        Ok(json!({"deleted":id}))
    }
    pub fn add(&self, t: &V, target: &sources::Target, path: &Path, lrc: bool) -> Result<V> {
        self.db.execute("INSERT INTO downloads (uid,source,source_id,title,artists,album,quality,ext,path,size,duration,cover_url,provider,lyrics,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%S','now','localtime'))",params![
            s(&t["uid"]),s(&t["source"]),s(&t["source_id"]),s(&t["title"]),t["artists"].to_string(),s(&t["album"]),
            target.quality,target.ext,path.to_string_lossy(),path.metadata()?.len(),t["duration"].as_i64().unwrap_or(0),s(&t["cover_url"]),target.provider,lrc])?;
        self.item(self.db.last_insert_rowid())
    }

    // 使用 SQLite 临时表和有上限的页缓存。保留原有一小时有效期，退出时由 SQLite 删除。
    pub fn remember(&mut self, rows: Vec<Track>) -> Result<V> {
        let tx = self.db.transaction()?;
        let mut out = Vec::with_capacity(rows.len());
        tx.execute("DELETE FROM tracks WHERE expires<unixepoch()", [])?;
        {
            let mut st =
                tx.prepare("INSERT OR REPLACE INTO tracks VALUES(?,?,?,unixepoch()+3600)")?;
            for Track(v, extra) in rows {
                st.execute(params![s(&v["uid"]), v.to_string(), extra.to_string()])?;
                out.push(v);
            }
        }
        tx.commit()?;
        Ok(V::Array(out))
    }
    pub fn track(&self, uid: &str) -> Result<Track> {
        let (a, b): (String, String) = self
            .db
            .query_row(
                "SELECT data,extra FROM tracks WHERE uid=? AND expires>=unixepoch()",
                [uid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|_| "搜索结果已过期，请重新搜索")?;
        Ok(Track(serde_json::from_str(&a)?, serde_json::from_str(&b)?))
    }
    pub fn lyrics(&self, uid: &str) -> Option<V> {
        let text: String = self
            .db
            .query_row(
                "SELECT data FROM lines WHERE uid=? AND expires>=unixepoch()",
                [uid],
                |r| r.get(0),
            )
            .ok()?;
        serde_json::from_str(&text).ok()
    }
    pub fn save_lyrics(&self, uid: &str, v: &V) {
        let _ = self
            .db
            .execute("DELETE FROM lines WHERE expires<unixepoch()", []);
        let _ = self.db.execute(
            "INSERT OR REPLACE INTO lines VALUES(?,?,unixepoch()+21600)",
            params![uid, v.to_string()],
        );
    }

    /* ---------- 本地引用索引（不复制音频，只记路径与标签） ---------- */

    /// 某个根目录下已有条目的 rel_path -> (size, mtime, 有封面, 标签状态)，用于扫描时判断文件是否变动。
    pub fn localref_existing(&self, root: &str) -> Result<HashMap<String, (i64, i64, bool, String)>> {
        let mut st = self
            .db
            .prepare("SELECT rel_path,size,mtime,has_cover,tag_state FROM local_tracks WHERE root=?")?;
        let rows = st
            .query_map([root], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    (
                        r.get(1)?,
                        r.get(2)?,
                        r.get::<_, i64>(3).unwrap_or(0) != 0,
                        r.get::<_, String>(4).unwrap_or_default(),
                    ),
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows.into_iter().collect())
    }

    pub fn localref_apply(
        &mut self,
        root: &Path,
        scanned: &[localref::Scanned],
        probed: &HashMap<String, localref::Probed>,
    ) -> Result<V> {
        let root_key = localref::root_key(root);
        let name = root
            .file_name()
            .and_then(|n| n.to_str())
            .map(str::to_string)
            .unwrap_or_else(|| root_key.clone());
        let tx = self.db.transaction()?;
        let existed_root: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM local_roots WHERE path=?",
                [&root_key],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let existing: HashMap<String, (i64, i64)> = {
            let mut st = tx.prepare("SELECT rel_path,size,mtime FROM local_tracks WHERE root=?")?;
            let rows = st
                .query_map([&root_key], |r| {
                    Ok((r.get::<_, String>(0)?, (r.get(1)?, r.get(2)?)))
                })?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            rows.into_iter().collect()
        };
        tx.execute(
            "INSERT INTO local_roots(path,name,added_at,scanned_at) VALUES(?,?,strftime('%Y-%m-%dT%H:%M:%S','now','localtime'),strftime('%Y-%m-%dT%H:%M:%S','now','localtime'))
             ON CONFLICT(path) DO UPDATE SET name=excluded.name, scanned_at=excluded.scanned_at",
            params![root_key, name],
        )?;
        let mut added = 0usize;
        let mut updated = 0usize;
        let mut skipped = 0usize;
        let mut failed = 0usize;
        let mut seen: HashSet<String> = HashSet::with_capacity(scanned.len());
        for item in scanned {
            seen.insert(item.rel_path.clone());
            let unchanged = existing
                .get(&item.rel_path)
                .map(|(size, mtime)| *size == item.size && *mtime == item.mtime)
                .unwrap_or(false);
            // 未变化但带了待补全数据（如旧索引里缺 APE 封面）时也按更新处理。
            if unchanged && !probed.contains_key(&item.rel_path) {
                skipped += 1;
                continue;
            }
            let Some(p) = probed.get(&item.rel_path) else {
                failed += 1;
                continue;
            };
            let id = localref::id_of(&root_key, &item.rel_path);
            save_local_track(&tx, &id, &root_key, item, p)?;
            if existing.contains_key(&item.rel_path) {
                updated += 1;
            } else {
                added += 1;
            }
        }
        // 本次扫描没再出现的文件：从索引移除（不动磁盘上的任何文件）。
        let mut removed = 0usize;
        for rel in existing.keys() {
            if seen.contains(rel) {
                continue;
            }
            let id = localref::id_of(&root_key, rel);
            tx.execute(
                "DELETE FROM local_tracks WHERE root=? AND rel_path=?",
                params![root_key, rel],
            )?;
            tx.execute("DELETE FROM local_covers WHERE id=?", params![id])?;
            removed += 1;
        }
        tx.commit()?;
        Ok(json!({
            "root": root_key,
            "folder": root_key.rsplit(['/', '\\']).next().unwrap_or("").to_string(),
            "added": added,
            "updated": updated,
            "removed": removed,
            "skipped": skipped,
            "failed": failed,
            "total": scanned.len(),
            "existed": existed_root > 0,
        }))
    }

    pub fn localref_list(&self) -> Result<V> {
        let sql = format!(
            "{LOCAL_TRACK_SELECT} ORDER BY r.name COLLATE NOCASE, t.rel_path COLLATE NOCASE"
        );
        let mut st = self.db.prepare(&sql)?;
        let tracks = st
            .query_map([], local_row)?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut st = self.db.prepare(
            "SELECT r.path, r.name, r.added_at, r.scanned_at, COUNT(t.id), COALESCE(SUM(t.size),0)
             FROM local_roots r LEFT JOIN local_tracks t ON t.root=r.path
             GROUP BY r.path ORDER BY r.name COLLATE NOCASE, r.path COLLATE NOCASE",
        )?;
        let folders = st
            .query_map([], |row| {
                Ok(json!({
                    "path": field(row, "path"),
                    "name": field(row, "name"),
                    "addedAt": field(row, "added_at"),
                    "scannedAt": field(row, "scanned_at"),
                    "count": row.get::<_, i64>(4).unwrap_or(0),
                    "size": row.get::<_, i64>(5).unwrap_or(0),
                }))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let total_size: i64 = tracks
            .iter()
            .map(|t| t["size"].as_i64().unwrap_or(0))
            .sum();
        Ok(json!({
            "folders": folders,
            "tracks": tracks,
            "stats": {"count": tracks.len(), "size": total_size},
        }))
    }

    pub fn localref_item(&self, id: &str) -> Result<V> {
        let sql = format!("{LOCAL_TRACK_SELECT} WHERE t.id=?");
        self.db
            .query_row(&sql, [id], local_row)
            .map_err(|_| "索引里没有这首歌".into())
    }

    pub fn localref_cover(&self, id: &str) -> Result<Option<(String, Vec<u8>)>> {
        match self.db.query_row(
            "SELECT mime,data FROM local_covers WHERE id=?",
            [id],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)),
        ) {
            Ok(v) => Ok(Some(v)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn localref_remove_ids(&mut self, ids: &[String]) -> Result<V> {
        let tx = self.db.transaction()?;
        let mut removed = 0usize;
        for id in ids {
            tx.execute("DELETE FROM local_covers WHERE id=?", [id])?;
            removed += tx.execute("DELETE FROM local_tracks WHERE id=?", [id])?;
        }
        tx.commit()?;
        Ok(json!({"removed": removed}))
    }

    pub fn localref_remove_root(&mut self, root: &str) -> Result<V> {
        let tx = self.db.transaction()?;
        let name: String = tx
            .query_row("SELECT name FROM local_roots WHERE path=?", [root], |r| r.get(0))
            .unwrap_or_default();
        let removed = tx.execute("DELETE FROM local_tracks WHERE root=?", [root])?;
        tx.execute(
            "DELETE FROM local_covers WHERE id NOT IN (SELECT id FROM local_tracks)",
            [],
        )?;
        tx.execute("DELETE FROM local_roots WHERE path=?", [root])?;
        tx.commit()?;
        Ok(json!({"removed": removed, "folder": name, "root": root}))
    }

    pub fn localref_ids_for(&self, root: &str) -> Result<Vec<String>> {
        let mut st = self.db.prepare("SELECT id FROM local_tracks WHERE root=?")?;
        let ids = st
            .query_map([root], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(ids)
    }

    pub fn localref_root_exists(&self, path: &str) -> Result<bool> {
        let count: i64 = self.db.query_row(
            "SELECT COUNT(*) FROM local_roots WHERE path=?",
            [path],
            |r| r.get(0),
        )?;
        Ok(count > 0)
    }

    /// 联网匹配到的歌词只写入索引，不主动改原文件或生成 .lrc。
    pub fn localref_update_lrc(
        &self,
        id: &str,
        lrc: &str,
        translated: &str,
        source: &str,
    ) -> Result<V> {
        self.db.execute(
            "UPDATE local_tracks SET lrc=?, lrc_translated=?, lyric_source=? WHERE id=?",
            params![lrc, translated, source, id],
        )?;
        self.localref_item(id)
    }

    /// 标签写回原文件 / 从文件重新读取之后，用最新探测结果刷新索引行。
    pub fn localref_update_from_probe(
        &self,
        id: &str,
        p: &localref::Probed,
        lyric_source: &str,
    ) -> Result<V> {
        let (root, rel): (String, String) = self.db.query_row(
            "SELECT root,rel_path FROM local_tracks WHERE id=?",
            [id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let abs = Path::new(&root).join(&rel);
        let meta = fs::metadata(&abs).ok();
        let size = meta.as_ref().map(|m| m.len() as i64).unwrap_or(0);
        let mtime = meta.as_ref().map(mtime_ms).unwrap_or(0);
        let has_cover = i64::from(p.cover.is_some());
        self.db.execute(
            "UPDATE local_tracks SET size=?, mtime=?, title=?, artist=?, artists=?, album=?, duration=?, lrc=?, lrc_translated='', lyric_source=?, has_cover=?, tag_state=? WHERE id=?",
            params![
                size,
                mtime,
                p.title,
                p.artist,
                json!(p.artists).to_string(),
                p.album,
                p.duration,
                p.lrc,
                lyric_source,
                has_cover,
                p.tag_state,
                id
            ],
        )?;
        match &p.cover {
            Some((mime, data)) => {
                self.db.execute(
                    "INSERT OR REPLACE INTO local_covers(id,mime,data) VALUES(?,?,?)",
                    params![id, mime, data],
                )?;
            }
            None => {
                self.db
                    .execute("DELETE FROM local_covers WHERE id=?", [id])?;
            }
        }
        self.localref_item(id)
    }
}

const LOCAL_TRACK_SELECT: &str = "SELECT t.id,t.root,t.rel_path,t.name,t.ext,t.size,t.mtime,t.title,t.artist,t.artists,t.album,t.duration,t.lrc,t.lrc_translated,t.lyric_source,t.quality,t.has_cover,t.tag_state,t.added_at,r.name AS root_name FROM local_tracks t JOIN local_roots r ON r.path=t.root";

fn mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn local_row(row: &Row) -> rusqlite::Result<V> {
    let root = field(row, "root");
    let rel_path = field(row, "rel_path");
    let name = field(row, "name");
    let ext = field(row, "ext");
    let id = field(row, "id");
    let artist = field(row, "artist");
    let abs = Path::new(&root).join(&rel_path);
    let artists: V = serde_json::from_str(&field(row, "artists")).unwrap_or(json!([]));
    let has_cover = row.get::<_, i64>("has_cover").unwrap_or(0) != 0;
    Ok(json!({
        "kind": "localfile",
        "id": id,
        "fingerprint": format!("{root}|{rel_path}"),
        "root": root,
        "path": abs.to_string_lossy(),
        "relPath": rel_path,
        "folder": field(row, "root_name"),
        "name": name,
        "ext": ext,
        "size": row.get::<_, i64>("size").unwrap_or(0),
        "lastModified": row.get::<_, i64>("mtime").unwrap_or(0),
        "title": field(row, "title"),
        "artist": artist.clone(),
        "artists": artists,
        "artist_text": if artist.is_empty() { "未知艺术家".to_string() } else { artist },
        "album": field(row, "album"),
        "duration": row.get::<_, i64>("duration").unwrap_or(0),
        "quality": field(row, "quality"),
        "tagState": field(row, "tag_state"),
        "lrc": field(row, "lrc"),
        "lrcTranslated": field(row, "lrc_translated"),
        "lyricSource": field(row, "lyric_source"),
        "cover": "",
        "cover_url": if has_cover { format!("api/localref/{id}/cover") } else { String::new() },
        "src": format!("api/localref/{id}/stream"),
        "addedAt": field(row, "added_at"),
        "source": "localfolder",
        "exists": abs.is_file(),
    }))
}

fn save_local_track(
    tx: &rusqlite::Connection,
    id: &str,
    root: &str,
    item: &localref::Scanned,
    p: &localref::Probed,
) -> rusqlite::Result<()> {
    let quality = match item.ext.as_str() {
        "flac" | "wav" | "ape" | "alac" | "aiff" | "aif" => "flac",
        _ => "320k",
    };
    let source = if p.lrc.trim().is_empty() { "" } else { "文件标签" };
    let has_cover = i64::from(p.cover.is_some());
    tx.execute(
        "INSERT INTO local_tracks(id,root,rel_path,name,ext,size,mtime,title,artist,artists,album,duration,lrc,lrc_translated,lyric_source,quality,has_cover,tag_state,added_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'',?,?,?,?,strftime('%Y-%m-%dT%H:%M:%S','now','localtime'))
         ON CONFLICT(root,rel_path) DO UPDATE SET name=excluded.name, ext=excluded.ext, size=excluded.size, mtime=excluded.mtime,
           title=excluded.title, artist=excluded.artist, artists=excluded.artists, album=excluded.album, duration=excluded.duration,
           lrc=excluded.lrc, lrc_translated='', lyric_source=excluded.lyric_source, quality=excluded.quality, has_cover=excluded.has_cover, tag_state=excluded.tag_state",
        params![
            id,
            root,
            item.rel_path,
            item.name,
            item.ext,
            item.size,
            item.mtime,
            p.title,
            p.artist,
            json!(p.artists).to_string(),
            p.album,
            p.duration,
            p.lrc,
            source,
            quality,
            has_cover,
            p.tag_state
        ],
    )?;
    match &p.cover {
        Some((mime, data)) => {
            tx.execute(
                "INSERT OR REPLACE INTO local_covers(id,mime,data) VALUES(?,?,?)",
                params![id, mime, data],
            )?;
        }
        None => {
            tx.execute("DELETE FROM local_covers WHERE id=?", params![id])?;
        }
    }
    Ok(())
}
