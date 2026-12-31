use crate::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use lofty::{
    config::WriteOptions,
    picture::{MimeType, Picture, PictureType},
    prelude::*,
    tag::{Tag, TagType},
};

const MAX_IMAGE: usize = 6 << 20;
pub fn picture(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.len() > MAX_IMAGE {
        return None;
    }
    if bytes.starts_with(b"\xff\xd8\xff") {
        Some(("jpg", "image/jpeg"))
    } else if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("png", "image/png"))
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some(("webp", "image/webp"))
    } else {
        None
    }
}
fn find_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}
/// 读取标签里的内嵌封面。lofty 的 `pictures()` 不会展开 APEv2 的二进制封面项（Cover Art (...)），
/// 这里额外兼容：封面项格式为「文件名\0图片数据」，按图片魔数截出图片本体。
pub fn tag_cover(tag: &Tag) -> Option<Vec<u8>> {
    if let Some(p) = tag.pictures().iter().find(|p| picture(p.data()).is_some()) {
        return Some(p.data().to_vec());
    }
    for item in tag.items() {
        let Some(key) = item.key().map_key(TagType::Ape, true) else {
            continue;
        };
        if !key.to_ascii_lowercase().starts_with("cover art") {
            continue;
        }
        let Some(bytes) = item.value().binary() else {
            continue;
        };
        if bytes.len() > MAX_IMAGE + 1024 {
            continue;
        }
        for magic in [&b"\xff\xd8\xff"[..], &b"\x89PNG\r\n\x1a\n"[..], &b"RIFF"[..]] {
            if let Some(pos) = find_bytes(bytes, magic) {
                let slice = &bytes[pos..];
                if picture(slice).is_some() {
                    return Some(slice.to_vec());
                }
            }
        }
    }
    None
}
fn image(url: &str, r: &str) -> Option<Vec<u8>> {
    let bytes = net::fetch(url, r, "", &[], MAX_IMAGE).ok()?;
    picture(&bytes)?;
    Some(bytes)
}
pub fn cover(t: &V, lookup: bool) -> Option<Vec<u8>> {
    let url = s(&t["cover_url"]);
    if t["source"] == "netease" && url.contains("param=240y240") {
        let url = url.replacen("http:", "https:", 1);
        let r = "https://music.163.com/";
        if let Some(data) = image(&url.replace("240y240", "900y900"), r).or_else(|| image(&url, r))
        {
            return Some(data);
        }
    } else if let Some(data) = image(url, "") {
        return Some(data);
    }
    if !lookup {
        return None;
    }
    let q = net::encode(&format!("{} {}", s(&t["artist_text"]), s(&t["title"])));
    let res = net::get(
        &format!("https://itunes.apple.com/search?term={q}&media=music&entity=song&limit=1"),
        "",
    )
    .ok()?;
    image(
        &s(&res["results"][0]["artworkUrl100"]).replace("100x100", "600x600"),
        "",
    )
}
pub fn embedded(path: &Path, art: bool) -> Option<Vec<u8>> {
    let audio = lofty::read_from_path(path).ok()?;
    for tag in audio.tags() {
        if art {
            if let Some(data) = tag_cover(tag) {
                return Some(data);
            }
        } else if let Some(text) = tag.get_string(&ItemKey::Lyrics) {
            return Some(text.as_bytes().into());
        }
    }
    None
}
pub fn tags(path: &Path) -> Result<V> {
    let mut out = json!({});
    let audio = lofty::read_from_path(path)?;
    for tag in audio.tags() {
        for (k, field) in [
            ("artist_text", ItemKey::TrackArtist),
            ("title", ItemKey::TrackTitle),
            ("album", ItemKey::AlbumTitle),
            ("lrc", ItemKey::Lyrics),
        ] {
            let value = tag.get_strings(&field).collect::<Vec<_>>().join(" / ");
            if !value.is_empty() && out[k].is_null() {
                out[k] = json!(
                    value
                        .chars()
                        .take(if k == "lrc" { 500000 } else { 500 })
                        .collect::<String>()
                )
            }
        }
        if out["art"].is_null()
            && let Some(data) = tag_cover(tag)
            && let Some((_, mime)) = picture(&data)
        {
            out["art"] = json!(format!("data:{mime};base64,{}", STANDARD.encode(&data)));
        }
    }
    Ok(out)
}
pub fn write_tags(path: &Path, t: &V, lrc: &str, art: &[u8]) -> Result<()> {
    let kind = match path.extension().and_then(|x| x.to_str()) {
        Some("mp3") => TagType::Id3v2,
        Some("flac" | "ogg" | "opus") => TagType::VorbisComments,
        Some("m4a") => TagType::Mp4Ilst,
        _ => return Ok(()),
    };
    let mut tag = Tag::new(kind);
    tag.set_title(s(&t["title"]).into());
    tag.set_artist(s(&t["artist_text"]).into());
    if !s(&t["album"]).is_empty() {
        tag.set_album(s(&t["album"]).into())
    }
    if !lrc.is_empty() {
        tag.insert_text(ItemKey::Lyrics, lrc.into());
    }
    if let Some((_, mime)) = picture(art) {
        tag.push_picture(Picture::new_unchecked(
            PictureType::CoverFront,
            Some(MimeType::from_str(mime)),
            None,
            art.to_vec(),
        ));
    }
    tag.save_to_path(path, WriteOptions::default())?;
    Ok(())
}
pub fn validate(path: &Path, expected: f64) -> Result<()> {
    let size = path.metadata()?.len();
    if size < 32768 {
        return Err("文件太小，可能只拿到了试听片段".into());
    }
    let audio = lofty::probe::Probe::open(path)?.guess_file_type()?.read()?;
    let seconds = audio.properties().duration().as_secs_f64();
    if expected >= 30.
        && seconds > 0.
        && (seconds < (expected * 0.6).min(expected - 15.) || size as f64 * 8. / seconds < 48000.)
    {
        return Err(format!("音频时长或码率异常，仅 {seconds:.0} 秒，已丢弃").into());
    }
    Ok(())
}
pub fn name(t: &V) -> String {
    let raw = format!(
        "{} - {}",
        s(&t["artist_text"]).replace(" / ", "、"),
        s(&t["title"])
    );
    let text: String = raw
        .chars()
        .filter(|c| !matches!(*c,'\u{1f000}'..='\u{1faff}'|'\u{2600}'..='\u{27bf}'|'\u{fe0f}'))
        .map(|c| {
            if c.is_control() || "\\/:*?\"<>|".contains(c) {
                ' '
            } else {
                c
            }
        })
        .collect();
    let mut name = text.split_whitespace().collect::<Vec<_>>().join(" ");
    name.truncate(name.floor_char_boundary(180));
    let name = name.trim_matches([' ', '.']);
    if name.is_empty() {
        "未命名".into()
    } else {
        name.into()
    }
}
pub fn audio_mime(p: &Path) -> Option<&'static str> {
    Some(match p.extension()?.to_str()?.to_lowercase().as_str() {
        "mp3" => "audio/mpeg",
        "flac" => "audio/flac",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "aiff" | "aif" => "audio/aiff",
        "ogg" | "opus" | "oga" => "audio/ogg",
        "wma" => "audio/x-ms-wma",
        "ape" => "audio/ape",
        "alac" => "audio/alac",
        _ => return None,
    })
}
fn write_kind(path: &Path) -> Option<TagType> {
    Some(match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "mp3" => TagType::Id3v2,
        "flac" | "ogg" | "oga" | "opus" => TagType::VorbisComments,
        "m4a" | "mp4" => TagType::Mp4Ilst,
        "wav" => TagType::RiffInfo,
        "aiff" | "aif" => TagType::AiffText,
        "ape" => TagType::Ape,
        _ => return None,
    })
}
const TEXT_FIELDS: [(&str, ItemKey); 8] = [
    ("title", ItemKey::TrackTitle),
    ("artist", ItemKey::TrackArtist),
    ("album", ItemKey::AlbumTitle),
    ("album_artist", ItemKey::AlbumArtist),
    ("track", ItemKey::TrackNumber),
    ("disc", ItemKey::DiscNumber),
    ("genre", ItemKey::Genre),
    ("comment", ItemKey::Comment),
];
/// 读取一首歌的可编辑标签字段（歌名、歌手、专辑、年份、音轨、碟号、流派、备注、歌词、封面）。
pub fn fields(path: &Path) -> Result<V> {
    let audio = lofty::read_from_path(path)?;
    let mut out = json!({"title":"","artist":"","album":"","album_artist":"","year":"","track":"","disc":"","genre":"","comment":"","lyrics":""});
    for tag in audio.tags() {
        for (name, key) in &TEXT_FIELDS {
            if !s(&out[*name]).is_empty() {
                continue;
            }
            if let Some(value) = tag.get_string(key).map(str::trim).filter(|v| !v.is_empty()) {
                out[*name] = json!(value);
            }
        }
        if s(&out["year"]).is_empty() {
            let year = tag
                .get_string(&ItemKey::Year)
                .or_else(|| tag.get_string(&ItemKey::RecordingDate))
                .map(str::trim)
                .unwrap_or("");
            if !year.is_empty() {
                out["year"] = json!(year);
            }
        }
        if s(&out["lyrics"]).is_empty()
            && let Some(text) = tag.get_string(&ItemKey::Lyrics)
            && !text.trim().is_empty()
        {
            out["lyrics"] = json!(text.chars().take(200000).collect::<String>());
        }
        if out["art"].is_null()
            && let Some(data) = tag_cover(tag)
            && let Some((_, mime)) = picture(&data)
        {
            out["art"] = json!(format!("data:{mime};base64,{}", STANDARD.encode(&data)));
        }
    }
    Ok(out)
}
/// 把编辑后的字段写回音频标签（只改动传入的字段；空字符串表示清除该字段）。
pub fn edit(path: &Path, fields: &V) -> Result<()> {
    let Some(kind) = write_kind(path) else {
        return Err("这种音频格式暂不支持在音乐坞里写入标签".into());
    };
    let audio = lofty::read_from_path(path)?;
    let mut tag = audio
        .tags()
        .iter()
        .find(|tag| tag.tag_type() == kind)
        .or_else(|| audio.tags().first())
        .cloned()
        .unwrap_or_else(|| Tag::new(kind));
    for (name, key) in TEXT_FIELDS {
        let Some(value) = fields.get(name).and_then(|v| v.as_str()) else {
            continue;
        };
        let value = value.trim();
        if value.is_empty() {
            tag.remove_key(&key);
        } else {
            tag.insert_text(key, value.to_string());
        }
    }
    if let Some(value) = fields.get("year").and_then(|v| v.as_str()) {
        let digits: String = value.chars().filter(|c| c.is_ascii_digit()).take(4).collect();
        if digits.len() == 4 {
            if let Ok(year) = digits.parse::<u32>() {
                tag.set_year(year);
            }
        } else {
            tag.remove_year();
        }
    }
    if let Some(value) = fields.get("lyrics").and_then(|v| v.as_str()) {
        if value.trim().is_empty() {
            tag.remove_key(&ItemKey::Lyrics);
        } else {
            tag.insert_text(ItemKey::Lyrics, value.to_string());
        }
    }
    tag.save_to_path(path, WriteOptions::default())?;
    Ok(())
}
pub fn decode_lrc(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.trim_start_matches('\u{feff}').into();
    }
    // 旧版 GB18030 歌词使用纯 Rust 解码，Windows / Linux / macOS 行为一致。
    let (text, _, _) = encoding_rs::GB18030.decode(bytes);
    text.trim_start_matches('\u{feff}').to_owned()
}
