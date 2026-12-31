//! 本地音乐「引用模式」：只扫描音乐文件夹并记录索引引用，不复制音频文件。
//! 播放、标签编辑直接读写原文件；同目录同名 .lrc 与内嵌封面/歌词在扫描时解析进索引。
use crate::*;
use lofty::prelude::*;

pub struct Scanned {
    pub rel_path: String,
    pub name: String,
    pub ext: String,
    pub size: i64,
    pub mtime: i64,
    pub abs: PathBuf,
}

pub struct Probed {
    pub title: String,
    pub artist: String,
    pub artists: Vec<String>,
    pub album: String,
    pub lrc: String,
    pub duration: i64,
    pub cover: Option<(String, Vec<u8>)>,
    /// 标签完整度："ok" 正常；"missing" 无内嵌标题/歌手（靠文件名猜）；"suspicious" 标签不全或疑似来源串/歌名当歌手。
    pub tag_state: &'static str,
}

/// 歌手看起来不是真人名（来源站名、未知占位、与歌名相同）时判为可疑标签。
fn suspicious_tag(title: &str, artist: &str) -> bool {
    let title_l = title.trim().to_lowercase();
    let artist_l = artist.trim().to_lowercase();
    if title_l.is_empty() || artist_l.is_empty() {
        return true;
    }
    if title_l == artist_l {
        return true;
    }
    const BAD_ARTISTS: &[&str] = &[
        "kuwo",
        "kugou",
        "netease",
        "qq",
        "qqmusic",
        "5sing",
        "unknown",
        "unknown artist",
        "未知",
        "未知艺术家",
        "未知歌手",
        "酷我",
        "酷狗",
        "网易云",
        "网易云音乐",
        "qq音乐",
    ];
    if BAD_ARTISTS.iter().any(|bad| artist_l == *bad || artist_l.starts_with(bad)) {
        return true;
    }
    let bad_title = title_l == "unknown"
        || title_l.starts_with("未知")
        || title_l == "untitled"
        || title_l == "未命名";
    if bad_title {
        return true;
    }
    // 来源域名串进歌手/歌名（如 kuwo.cn、music.163.com）。
    ["kuwo.", "kugou.", "music.163", "y.qq.com"]
        .iter()
        .any(|host| artist_l.contains(host) || title_l.contains(host))
}

fn fnv(s: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

/// 根目录路径规整：Windows 下统一反斜杠分隔并去掉末尾斜杠（盘符根目录除外）。
pub fn root_key(path: &Path) -> String {
    let text = path.to_string_lossy();
    let sep = if cfg!(windows) { '\\' } else { '/' };
    let mut out = text.replace(['\\', '/'], &sep.to_string());
    while out.len() > 1
        && out.ends_with(sep)
        && !(cfg!(windows) && out.ends_with(":\\"))
    {
        out.pop();
    }
    out
}

/// 曲目编号只由「根目录 + 相对路径」决定，重新扫描后保持不变。
pub fn id_of(root: &str, rel: &str) -> String {
    format!(
        "lr{:016x}",
        fnv(&format!("{}\n{}", root.to_lowercase(), rel.to_lowercase()))
    )
}

fn skip_dir(name: &str) -> bool {
    name.starts_with('.')
        || matches!(
            name,
            "@eaDir" | "System Volume Information" | "$RECYCLE.BIN" | "node_modules"
        )
}

/// 递归扫描文件夹里的音频文件；不跟随符号链接目录，避免循环。
pub fn scan(root: &Path) -> Vec<Scanned> {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new(), 0usize)];
    while let Some((dir, prefix, depth)) = stack.pop() {
        if depth > 16 {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut items: Vec<_> = entries.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        for entry in items {
            let path = entry.path();
            let Some(name) = path
                .file_name()
                .and_then(|n| n.to_str())
                .map(str::to_string)
            else {
                continue;
            };
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() {
                continue;
            }
            if meta.is_dir() {
                if skip_dir(&name) {
                    continue;
                }
                let rel = if prefix.is_empty() {
                    name.clone()
                } else {
                    format!("{prefix}/{name}")
                };
                stack.push((path, rel, depth + 1));
            } else if meta.is_file() && media::audio_mime(&path).is_some() {
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .map(|e| e.to_lowercase())
                    .unwrap_or_default();
                let rel_path = if prefix.is_empty() {
                    name.clone()
                } else {
                    format!("{prefix}/{name}")
                };
                let mtime = meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                out.push(Scanned {
                    rel_path,
                    name,
                    ext,
                    size: meta.len() as i64,
                    mtime,
                    abs: path,
                });
            }
        }
    }
    out.sort_by(|a, b| {
        a.rel_path
            .to_lowercase()
            .cmp(&b.rel_path.to_lowercase())
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    out
}

fn split_artists(artist: &str) -> Vec<String> {
    artist
        .split(['/', '、'])
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect()
}

/// 从文件名猜「歌手 - 歌名」，去掉开头的曲目编号。
fn guess_title(name: &str) -> (String, String) {
    let stem = name.rsplit_once('.').map(|(s, _)| s).unwrap_or(name).trim();
    let chars: Vec<char> = stem.chars().collect();
    let mut idx = 0;
    while idx < chars.len() && idx < 3 && chars[idx].is_ascii_digit() {
        idx += 1;
    }
    let mut text: String = stem.to_string();
    if idx > 0 {
        let mut j = idx;
        while j < chars.len() && (chars[j].is_whitespace() || matches!(chars[j], '.' | '-' | '_')) {
            j += 1;
        }
        if j > idx && j < chars.len() {
            let rest: String = chars[j..].iter().collect();
            if !rest.trim().is_empty() {
                text = rest;
            }
        }
    }
    for sep in [" - ", " – ", " — "] {
        if let Some((artist, title)) = text.split_once(sep) {
            let artist = artist.trim();
            let title = title.trim();
            if !artist.is_empty() && !title.is_empty() {
                return (artist.to_string(), title.to_string());
            }
        }
    }
    (String::new(), text.trim().to_string())
}

/// 读取音频标签、内嵌封面/歌词、时长；同目录同名 .lrc 优先于内嵌歌词。
pub fn probe(path: &Path) -> Probed {
    let mut title = String::new();
    let mut artist = String::new();
    let mut album = String::new();
    let mut lrc = String::new();
    let mut duration = 0i64;
    let mut cover: Option<(String, Vec<u8>)> = None;
    if let Ok(audio) = lofty::read_from_path(path) {
        let seconds = audio.properties().duration().as_secs_f64();
        if seconds.is_finite() && seconds > 0.0 {
            duration = seconds.round() as i64;
        }
        for tag in audio.tags() {
            if title.is_empty() {
                title = tag
                    .get_string(&ItemKey::TrackTitle)
                    .unwrap_or("")
                    .trim()
                    .to_string();
            }
            if artist.is_empty() {
                artist = tag
                    .get_string(&ItemKey::TrackArtist)
                    .unwrap_or("")
                    .trim()
                    .to_string();
            }
            if album.is_empty() {
                album = tag
                    .get_string(&ItemKey::AlbumTitle)
                    .unwrap_or("")
                    .trim()
                    .to_string();
            }
            if lrc.is_empty() {
                lrc = tag
                    .get_string(&ItemKey::Lyrics)
                    .unwrap_or("")
                    .trim()
                    .to_string();
            }
            if cover.is_none()
                && let Some(data) = media::tag_cover(tag)
                && let Some((_, mime)) = media::picture(&data)
            {
                cover = Some((mime.to_string(), data));
            }
        }
    }
    if let Ok(bytes) = fs::read(path.with_extension("lrc")) {
        let text = media::decode_lrc(&bytes);
        if !text.trim().is_empty() {
            lrc = text;
        }
    }
    // 记住标签原文（在按文件名猜之前），用来判断标签完整度。
    let tagged_title = title.clone();
    let tagged_artist = artist.clone();
    if title.is_empty() || artist.is_empty() {
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let (guess_artist, guess_title) = guess_title(name);
        if title.is_empty() {
            title = guess_title;
        }
        if artist.is_empty() {
            artist = guess_artist;
        }
    }
    if title.is_empty() {
        title = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("未命名")
            .to_string();
    }
    let tag_state = if tagged_title.trim().is_empty() && tagged_artist.trim().is_empty() {
        "missing"
    } else if tagged_title.trim().is_empty()
        || tagged_artist.trim().is_empty()
        || suspicious_tag(&tagged_title, &tagged_artist)
    {
        "suspicious"
    } else {
        "ok"
    };
    let artists = split_artists(&artist);
    Probed {
        title,
        artist,
        artists,
        album,
        lrc: lrc.chars().take(500_000).collect(),
        duration,
        cover,
        tag_state,
    }
}
