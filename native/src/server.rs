use crate::*;
use net::{decode, param};
use std::io::{self, BufWriter};
use tiny_http::{Header, Request, Response, StatusCode};

pub type LocalFiles = Arc<Mutex<std::collections::HashMap<String, PathBuf>>>;
pub struct State {
    pub db: Arc<Mutex<db::Db>>,
    pub jobs: Arc<Mutex<jobs::Queue>>,
    pub web: PathBuf,
    pub prefix: String,
    pub host: String,
    pub start: Instant,
    pub local: LocalFiles,
    /// 批量 MusicTag 打开的进程句柄：用来判断它是否还开着（用于自动读回后的停止时机）。
    pub musictag: Mutex<Option<std::process::Child>>,
}
fn header(k: &str, v: &str) -> Header {
    Header::from_bytes(k, v).unwrap()
}
fn value<'a>(r: &'a Request, k: &'static str) -> &'a str {
    r.headers()
        .iter()
        .find(|h| h.field.equiv(k))
        .map(|h| h.value.as_str())
        .unwrap_or("")
}
fn reply(req: Request, status: u16, body: Vec<u8>, mime: &str) {
    let _ = req.respond(
        Response::from_data(body)
            .with_status_code(status)
            .with_header(header("Content-Type", mime))
            .with_header(header("X-Content-Type-Options", "nosniff"))
            .with_header(header("Cache-Control", "no-store")),
    );
}
fn fail(req: Request, status: u16, msg: &str) {
    reply(
        req,
        status,
        json!({"detail":msg}).to_string().into_bytes(),
        "application/json",
    )
}
fn send_json(req: Request, result: Result<V>) {
    match result {
        Ok(v) => reply(req, 200, v.to_string().into_bytes(), "application/json"),
        Err(e) => fail(req, 400, &e.to_string()),
    }
}
fn range(raw: &str, size: u64) -> Option<(u64, u64)> {
    let (a, b) = raw.strip_prefix("bytes=")?.split_once('-')?;
    let last = size.checked_sub(1)?;
    let start = if a.is_empty() {
        size.saturating_sub(b.parse().ok()?)
    } else {
        a.parse().ok()?
    };
    let end = if b.is_empty() || a.is_empty() {
        last
    } else {
        last.min(b.parse().ok()?)
    };
    (start <= end).then_some((start, end))
}
fn send_file(req: Request, path: &Path, mime: &str) {
    let Ok(mut file) = fs::File::open(path) else {
        return fail(req, 404, "找不到文件");
    };
    let Ok(meta) = file.metadata() else {
        return fail(req, 404, "无法读取文件");
    };
    let size = meta.len();
    let mut headers = vec![
        header("Content-Type", mime),
        header("Accept-Ranges", "bytes"),
        header("Referrer-Policy", "no-referrer"),
        header("Cache-Control", "no-store"),
        header("X-Content-Type-Options", "nosniff"),
    ];
    if mime.starts_with("text/html") {
        headers.push(header("Content-Security-Policy","default-src 'self'; img-src 'self' https: http: data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"));
    }
    let range_header = value(&req, "Range");
    let (status, length) = if range_header.is_empty() {
        (200, size)
    } else {
        let Some((start, end)) = range(range_header, size) else {
            let _ = req.respond(
                Response::empty(416)
                    .with_header(header("Content-Range", &format!("bytes */{size}"))),
            );
            return;
        };
        if file.seek(io::SeekFrom::Start(start)).is_err() {
            return fail(req, 404, "无法定位文件");
        }
        headers.push(header(
            "Content-Range",
            &format!("bytes {start}-{end}/{size}"),
        ));
        (206, end - start + 1)
    };
    let _ = req.respond(
        Response::new(
            StatusCode(status),
            headers,
            file.take(length),
            Some(length as usize),
            None,
        )
        .with_chunked_threshold(usize::MAX),
    );
}
fn asset(req: Request, web: &Path, name: &str) {
    if name.contains(['/', '\\']) || name.starts_with('.') {
        return fail(req, 404, "无此资源");
    }
    let mime = match name.rsplit('.').next().unwrap_or_default() {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css",
        "mp3" => "audio/mpeg",
        "lrc" => "text/plain; charset=utf-8",
        "svg" => "image/svg+xml",
        _ => return fail(req, 404, "无此资源"),
    };
    send_file(req, &web.join(name), mime)
}
type Writer = BufWriter<Box<dyn Write + Send>>;
fn chunk(out: &mut Writer, data: &[u8]) -> io::Result<()> {
    write!(out, "{:x}\r\n", data.len())?;
    out.write_all(data)?;
    out.write_all(b"\r\n")?;
    out.flush()
}
fn events(req: Request) -> io::Result<Writer> {
    let mut out = BufWriter::new(req.into_writer());
    out.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nTransfer-Encoding: chunked\r\n\r\n")?;
    out.flush()?;
    Ok(out)
}
fn event(out: &mut Writer, msg: &str) -> io::Result<()> {
    chunk(out, format!("data: {msg}\n\n").as_bytes())
}
fn updates(req: Request, queue: &Mutex<jobs::Queue>) -> io::Result<()> {
    let rx = queue.lock().unwrap().subscribe();
    let mut out = events(req)?;
    loop {
        match rx.recv_timeout(Duration::from_secs(15)) {
            Ok(v) => event(&mut out, &v)?,
            Err(mpsc::RecvTimeoutError::Timeout) => chunk(&mut out, b": ping\n\n")?,
            Err(_) => return chunk(&mut out, &[]),
        }
    }
}
fn search(req: Request, st: &State, q: &str, stream: bool) -> Result<()> {
    let keyword = param(q, "q").trim().to_owned();
    if !(1..=100).contains(&keyword.chars().count()) {
        fail(req, 422, "关键词长度应在 1 到 100 之间");
        return Ok(());
    }
    let limit = param(q, "limit")
        .parse::<usize>()
        .unwrap_or(12)
        .clamp(1, 30);
    let keys = param(q, "sources");
    let sources: Vec<V> = serde_json::from_str(sources::SITES)?;
    let mut chosen: Vec<_> = sources
        .iter()
        .filter(|x| keys.split(',').any(|k| k == x["key"]))
        .collect();
    if chosen.is_empty() {
        chosen = sources
            .iter()
            .filter(|x| x["default_enabled"] == true)
            .collect()
    }
    let mut request = Some(req);
    let mut output = if stream {
        let mut w = events(request.take().unwrap())?;
        event(
            &mut w,
            &json!({"type":"start","keyword":keyword,"sources":chosen}).to_string(),
        )?;
        Some(w)
    } else {
        None
    };
    let (tx, rx) = mpsc::channel();
    let mut pending = std::collections::BTreeSet::new();
    let start = Instant::now();
    for item in chosen {
        let key = s(&item["key"]).to_owned();
        pending.insert(key.clone());
        let (tx, word) = (tx.clone(), keyword.clone());
        thread::spawn(move || {
            let result = sources::search(&key, &word, limit);
            let _ = tx.send((key, result));
        });
    }
    drop(tx);
    let mut all = json!({});
    let mut total = 0;
    while !pending.is_empty() {
        let timeout = Duration::from_secs(12).saturating_sub(start.elapsed());
        let (key, result) = rx
            .recv_timeout(timeout)
            .unwrap_or_else(|_| (pending.first().unwrap().clone(), Err("搜索超时".into())));
        if !pending.remove(&key) {
            continue;
        }
        let (tracks, error) = match result {
            Ok(rows) => (st.db.lock().unwrap().remember(rows)?, String::new()),
            Err(e) => (json!([]), e.to_string()),
        };
        let count = sources::list(&tracks).len();
        total += count;
        let v = json!({"type":"result","source":key,"tracks":tracks,"count":count,"error":error,"ms":start.elapsed().as_millis() as u64});
        if let Some(w) = &mut output {
            event(w, &v.to_string())?
        } else {
            all[key] = v
        }
    }
    if let Some(w) = &mut output {
        event(w, &json!({"type":"done","total":total}).to_string())?;
        chunk(w, &[])?
    }
    if let Some(req) = request {
        send_json(
            req,
            Ok(json!({"keyword":keyword,"results":all,"total":total})),
        )
    }
    Ok(())
}
fn preview(req: Request, mut track: sources::Track) {
    let Ok(target) = sources::resolve(&mut track, false, false) else {
        return fail(req, 502, "该曲目没有公开试听地址");
    };
    let range = value(&req, "Range")
        .strip_prefix("bytes=")
        .unwrap_or("")
        .to_owned();
    if !range.bytes().all(|b| b.is_ascii_digit() || b == b'-') {
        return fail(req, 416, "范围无效");
    }
    let mut request = Some(req);
    let mut output = None;
    let mut chunked = true;
    let result = net::stream(
        &target.url,
        target.referer,
        &range,
        &|| false,
        &mut |info, data| {
            if let Some(req) = request.take() {
                let mut w = BufWriter::new(req.into_writer());
                let code = if info.status == 206 {
                    "206 Partial Content"
                } else {
                    "200 OK"
                };
                let mime = if info.mime.starts_with("audio/") {
                    &info.mime
                } else {
                    media::audio_mime(Path::new(&format!("file.{}", target.ext)))
                        .unwrap_or("audio/mpeg")
                };
                write!(
                    w,
                    "HTTP/1.1 {code}\r\nContent-Type: {mime}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\n"
                )?;
                // WebKit 的音频解码器会先探测 bytes=0-1，再按 Content-Range 跳转。
                if let Some(length) = info.length {
                    chunked = false;
                    write!(w, "Content-Length: {length}\r\n")?;
                } else {
                    w.write_all(b"Transfer-Encoding: chunked\r\n")?;
                }
                if !info.range.is_empty() {
                    write!(w, "Content-Range: {}\r\n", info.range)?
                }
                w.write_all(b"\r\n")?;
                output = Some(w)
            }
            let w = output.as_mut().unwrap();
            if chunked {
                chunk(w, data)
            } else {
                w.write_all(data)?;
                w.flush()
            }
        },
    );
    if let Some(req) = request {
        fail(req, 502, "试听源暂时不可用")
    }
    if result.is_ok()
        && chunked
        && let Some(w) = &mut output
    {
        let _ = chunk(w, &[]);
    }
}
#[cfg(target_os = "windows")]
fn reveal_windows(path: &Path) -> bool {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SHParseDisplayName(
            name: *const u16,
            bind: *mut c_void,
            pidl: *mut *mut c_void,
            attrs: u32,
            out_attrs: *mut u32,
        ) -> i32;
        fn SHOpenFolderAndSelectItems(
            pidl: *const c_void,
            cidl: u32,
            apidl: *const *const c_void,
            flags: u32,
        ) -> i32;
    }
    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, coinit: u32) -> i32;
        fn CoTaskMemFree(ptr: *mut c_void);
        fn CoUninitialize();
    }
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let init = CoInitializeEx(std::ptr::null_mut(), 0x2);
        let owns = init == 0 || init == 1;
        let mut pidl: *mut c_void = std::ptr::null_mut();
        let mut ok = false;
        if SHParseDisplayName(
            wide.as_ptr(),
            std::ptr::null_mut(),
            &mut pidl,
            0,
            std::ptr::null_mut(),
        ) == 0
            && !pidl.is_null()
        {
            ok = SHOpenFolderAndSelectItems(pidl, 0, std::ptr::null(), 0) == 0;
            CoTaskMemFree(pidl);
        }
        if owns {
            CoUninitialize();
        }
        ok
    }
}
#[cfg(target_os = "windows")]
fn open_windows(path: &Path) -> bool {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn ShellExecuteW(
            hwnd: *mut c_void,
            op: *const u16,
            file: *const u16,
            params: *const u16,
            dir: *const u16,
            show: i32,
        ) -> isize;
    }
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let op: Vec<u16> = "open\0".encode_utf16().collect();
    unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            op.as_ptr(),
            wide.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        ) > 32
    }
}
fn reveal(path: &Path, file: bool) -> Result<V> {
    if !file {
        fs::create_dir_all(path)?;
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("/usr/bin/open");
        if file {
            cmd.arg("-R");
        }
        if !cmd.arg("--").arg(path).status()?.success() {
            return Err("无法打开文件夹".into());
        }
    }
    #[cfg(target_os = "windows")]
    {
        if file {
            if !reveal_windows(path) {
                std::process::Command::new("explorer")
                    .arg(format!("/select,{}", path.display()))
                    .spawn()?;
            }
        } else if !open_windows(path) {
            std::process::Command::new("explorer").arg(path).spawn()?;
        }
    }
    #[cfg(target_os = "linux")]
    {
        let target = if file {
            path.parent().unwrap_or(path)
        } else {
            path
        };
        if !std::process::Command::new("xdg-open")
            .arg(target)
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
        {
            return Err("无法打开文件夹".into());
        }
    }
    Ok(json!({"ok":true,"path":path}))
}
fn library(mut req: Request, st: &State, part: &str, q: &str) {
    let (id, action) = part.split_once('/').unwrap_or((part, ""));
    let Ok(id) = id.parse::<i64>() else {
        return fail(req, 404, "无此记录");
    };
    if req.method().as_str() == "DELETE" && action.is_empty() {
        let answer = st.db.lock().unwrap().delete(
            id,
            !matches!(param(q, "delete_file").as_str(), "false" | "0"),
        );
        return send_json(req, answer);
    }
    let Ok(item) = st.db.lock().unwrap().item(id) else {
        return fail(req, 404, "无此记录");
    };
    let path = Path::new(s(&item["path"]));
    match (req.method().as_str(), action) {
        ("GET" | "HEAD", "stream") => {
            if let Some(mime) = media::audio_mime(path) {
                send_file(req, path, mime)
            } else {
                fail(req, 404, "未知音频格式")
            }
        }
        ("POST", "reveal") => send_json(req, reveal(path, true)),
        ("GET", "tags") => {
            if !path.is_file() {
                return fail(req, 404, "音频文件已被移动或删除");
            }
            send_json(req, media::fields(path));
        }
        ("POST", "tags") => {
            let mut raw = Vec::new();
            if req
                .as_reader()
                .take(1048577)
                .read_to_end(&mut raw)
                .is_err()
                || raw.len() > 1048576
            {
                return fail(req, 413, "请求体过大");
            }
            let Ok(payload) = serde_json::from_slice::<V>(&raw) else {
                return fail(req, 400, "请求格式无效");
            };
            if !path.is_file() {
                return fail(req, 404, "音频文件已被移动或删除");
            }
            if let Err(e) = media::edit(path, &payload) {
                return fail(req, 422, &e.to_string());
            }
            // 歌词同时写一份同名 .lrc，其它播放器也能直接读到；清空歌词时把旧 .lrc 一并删掉。
            if let Some(lrc) = payload["lyrics"].as_str().map(str::trim).filter(|l| !l.is_empty())
                && payload["save_lrc"].as_bool() != Some(false)
            {
                let _ = fs::write(path.with_extension("lrc"), lrc);
            } else if payload["lyrics"].as_str() == Some("") {
                let _ = fs::remove_file(path.with_extension("lrc"));
            }
            let title = payload["title"].as_str().map(str::to_string);
            let artist = payload["artist"].as_str().map(str::to_string);
            let album = payload["album"].as_str().map(str::to_string);
            let lyrics = payload["lyrics"].as_str().map(str::to_string);
            let fields = json!({
                "title": title, "artist": artist, "album": album, "lyrics": lyrics,
            });
            send_json(req, st.db.lock().unwrap().update_tags(id, &fields));
        }
        // 用 MusicTag 等外部工具改过文件后，把磁盘上的标签重新读回曲库记录。
        ("POST", "refresh-tags") => {
            if !path.is_file() {
                return fail(req, 404, "音频文件已被移动或删除");
            }
            let answer = (|| -> Result<V> {
                let fresh = media::fields(path)?;
                let fields = json!({
                    "title": fresh["title"].clone(),
                    "artist": fresh["artist"].clone(),
                    "album": fresh["album"].clone(),
                    "lyrics": fresh["lyrics"].clone(),
                });
                st.db.lock().unwrap().update_tags(id, &fields)
            })();
            send_json(req, answer);
        }
        ("GET", "cover") => image_reply(
            req,
            media::embedded(path, true).or_else(|| media::cover(&item, false)),
            Some(&item),
        ),
        ("GET", "lyrics") => {
            let mut source = "本地文件";
            let mut lrc = if path.is_file() {
                fs::read(path.with_extension("lrc"))
                    .map(|v| media::decode_lrc(&v))
                    .unwrap_or_default()
            } else {
                String::new()
            };
            if lrc.trim().is_empty() {
                lrc = media::embedded(path, false)
                    .and_then(|d| String::from_utf8(d).ok())
                    .unwrap_or_default();
                source = "内嵌标签";
            }
            let data = if lrc.trim().is_empty() {
                lyrics(&st.db, &item)
            } else {
                json!({"lrc":lrc,"source":source,"matched":false})
            };
            send_json(req, Ok(data))
        }
        _ => fail(req, 404, "无此操作"),
    }
}
fn image_reply(req: Request, bytes: Option<Vec<u8>>, item: Option<&V>) {
    let Some(data) = bytes else {
        return fail(req, 404, "没有可用封面");
    };
    let Some((ext, mime)) = media::picture(&data) else {
        return fail(req, 404, "未知封面格式");
    };
    let mut res = Response::from_data(data)
        .with_header(header("Content-Type", mime))
        .with_header(header("Cache-Control", "private, max-age=3600"))
        .with_header(header("X-Content-Type-Options", "nosniff"));
    if let Some(t) = item {
        res = res.with_header(header(
            "Content-Disposition",
            &format!(
                "attachment; filename=\"cover.{ext}\"; filename*=UTF-8''{}.{ext}",
                net::encode(&media::name(t))
            ),
        ))
    }
    let _ = req.respond(res);
}

const MAX_TAG_BODY: u64 = 256 * 1024 * 1024;
const TAG_KEYS: [&str; 10] = [
    "title",
    "artist",
    "album",
    "album_artist",
    "year",
    "track",
    "disc",
    "genre",
    "comment",
    "lyrics",
];

/// 查找本机的 MusicTag（音乐标签）可执行文件；可用 MUSICDOCK_MUSICTAG 覆盖路径。
fn musictag_exe() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(custom) = std::env::var("MUSICDOCK_MUSICTAG") {
        let custom = custom.trim();
        if !custom.is_empty() {
            candidates.push(PathBuf::from(custom));
        }
    }
    #[cfg(windows)]
    {
        candidates.push(PathBuf::from(r"D:\tools\MusicTag\MusicTag.exe"));
        candidates.push(PathBuf::from(r"C:\Program Files\MusicTag\MusicTag.exe"));
        candidates.push(PathBuf::from(r"C:\Program Files (x86)\MusicTag\MusicTag.exe"));
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn temp_audio(st: &State, ext: &str) -> Result<PathBuf> {
    let base = db::expand(&std::env::var("MUSICDOCK_HOME").unwrap_or("~/.musicdock".into()));
    let dir = base.join("tags-tmp");
    fs::create_dir_all(&dir)?;
    let clean: String = ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(5)
        .collect();
    let ext = if clean.is_empty() {
        "mp3".to_string()
    } else {
        clean.to_lowercase()
    };
    let _ = st;
    Ok(dir.join(format!("{:016x}{:016x}.{ext}", random(), random())))
}

fn read_blob(req: &mut Request) -> Option<Vec<u8>> {
    let mut body = Vec::new();
    req.as_reader()
        .take(MAX_TAG_BODY + 1)
        .read_to_end(&mut body)
        .ok()?;
    (!body.is_empty() && body.len() as u64 <= MAX_TAG_BODY).then_some(body)
}

/// 本地索引里的音频以二进制上传，读取标签字段（不落库）。
fn tags_read(mut req: Request, st: &State, q: &str) {
    let Some(body) = read_blob(&mut req) else {
        return fail(req, 413, "文件过大或读取失败");
    };
    let Ok(tmp) = temp_audio(st, &param(q, "ext")) else {
        return fail(req, 500, "无法创建临时文件");
    };
    let result = (|| -> Result<V> {
        fs::write(&tmp, &body)?;
        media::fields(&tmp)
    })();
    let _ = fs::remove_file(&tmp);
    send_json(req, result);
}

/// 把标签字段写进上传的音频副本，返回修改后的完整音频字节（供前端写回本地索引）。
fn tags_edit(mut req: Request, st: &State, q: &str) {
    let Some(body) = read_blob(&mut req) else {
        return fail(req, 413, "文件过大或读取失败");
    };
    let mut fields = serde_json::Map::new();
    for key in TAG_KEYS {
        let present = q
            .split('&')
            .any(|p| p == key || p.split_once('=').map(|(k, _)| k) == Some(key));
        if present {
            fields.insert(key.to_string(), json!(param(q, key)));
        }
    }
    let Ok(tmp) = temp_audio(st, &param(q, "ext")) else {
        return fail(req, 500, "无法创建临时文件");
    };
    let result = (|| -> Result<Vec<u8>> {
        fs::write(&tmp, &body)?;
        media::edit(&tmp, &V::Object(fields))?;
        Ok(fs::read(&tmp)?)
    })();
    let _ = fs::remove_file(&tmp);
    match result {
        Ok(bytes) => {
            let res = Response::from_data(bytes)
                .with_header(header("Content-Type", "application/octet-stream"))
                .with_header(header("Cache-Control", "no-store"));
            let _ = req.respond(res);
        }
        Err(e) => fail(req, 422, &e.to_string()),
    }
}

/// 本地文件夹里的歌曲存在浏览器索引（IndexedDB）里，磁盘上没有路径；
/// 用 MusicTag 编辑时先上传一份临时副本到 `{home}/musictag-stage/{token}/原文件名`，
/// 让 MusicTag 直接改这个副本，改完再读回来替换本地索引里的音频。
fn stage_root() -> PathBuf {
    let base = db::expand(&std::env::var("MUSICDOCK_HOME").unwrap_or("~/.musicdock".into()));
    base.join("musictag-stage")
}
fn stage_token_ok(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 64
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}
fn stage_safe_name(raw: &str, ext: &str) -> String {
    let base = raw
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .trim_matches('.');
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
                '_'
            } else {
                c
            }
        })
        .collect();
    let mut name = cleaned.trim().trim_matches('.').to_string();
    if name.is_empty() {
        name = "audio".to_string();
    }
    if name.chars().count() > 120 {
        name = name.chars().take(120).collect();
    }
    let ext_clean: String = ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(5)
        .collect::<String>()
        .to_lowercase();
    let has_ext = name
        .rsplit_once('.')
        .map(|(_, e)| !e.is_empty() && e.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or(false);
    if !has_ext && !ext_clean.is_empty() {
        name.push('.');
        name.push_str(&ext_clean);
    }
    name
}
fn stage_find(token: &str) -> Option<PathBuf> {
    if !stage_token_ok(token) {
        return None;
    }
    let dir = stage_root().join(token);
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|p| p.is_file())
}
fn prune_stage(root: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let now = std::time::SystemTime::now();
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(token) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Some(file) = stage_find(token) else {
            continue;
        };
        let stale = fs::metadata(&file)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| now.duration_since(t).ok())
            .map(|d| d.as_secs() > 14 * 86400)
            .unwrap_or(false);
        if stale {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

/// POST musictag/stage?token=&name=&ext=  上传本地歌曲副本并让 MusicTag 打开它。
fn musictag_stage(mut req: Request, q: &str) {
    let Some(exe) = musictag_exe() else {
        return fail(req, 400, "没有找到 MusicTag.exe，请确认已安装在 D:////tools////MusicTag");
    };
    let token = param(q, "token");
    if !stage_token_ok(&token) {
        return fail(req, 400, "参数无效");
    }
    let Some(body) = read_blob(&mut req) else {
        return fail(req, 413, "文件过大或读取失败");
    };
    let name = stage_safe_name(&param(q, "name"), &param(q, "ext"));
    let root = stage_root();
    if let Err(e) = fs::create_dir_all(&root) {
        return fail(req, 500, &format!("无法创建临时目录：{e}"));
    }
    prune_stage(&root);
    let dir = root.join(&token);
    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
    if let Err(e) = fs::create_dir_all(&dir) {
        return fail(req, 500, &format!("无法创建临时目录：{e}"));
    }
    let target = dir.join(&name);
    if let Err(e) = fs::write(&target, &body) {
        let _ = fs::remove_dir_all(&dir);
        return fail(req, 500, &format!("无法写入临时文件：{e}"));
    }
    match std::process::Command::new(&exe).arg(&target).spawn() {
        Ok(_) => send_json(
            req,
            Ok(json!({"ok": true, "token": token, "path": exe, "file": target, "name": name})),
        ),
        Err(e) => {
            let _ = fs::remove_dir_all(&dir);
            fail(req, 400, &format!("无法启动 MusicTag：{e}"))
        }
    }
}

/// GET musictag/stage?token=  读取 MusicTag 保存后的标签与时间。
fn musictag_stage_info(req: Request, q: &str) {
    let Some(file) = stage_find(&param(q, "token")) else {
        return fail(req, 404, "还没有用 MusicTag 打开过这首歌，或者临时副本已过期");
    };
    let result = media::fields(&file).map(|fields| {
        let meta = fs::metadata(&file).ok();
        json!({
            "fields": fields,
            "name": file.file_name().and_then(|n| n.to_str()).unwrap_or(""),
            "size": meta.as_ref().map(|m| m.len()).unwrap_or(0),
            "modified": meta.as_ref().and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64).unwrap_or(0),
        })
    });
    send_json(req, result);
}

/// GET musictag/stage/file?token=  取回 MusicTag 保存后的完整音频字节。
fn musictag_stage_file(req: Request, q: &str) {
    let Some(file) = stage_find(&param(q, "token")) else {
        return fail(req, 404, "还没有用 MusicTag 打开过这首歌，或者临时副本已过期");
    };
    let Ok(bytes) = fs::read(&file) else {
        return fail(req, 500, "读取临时文件失败");
    };
    let res = Response::from_data(bytes)
        .with_header(header("Content-Type", "application/octet-stream"))
        .with_header(header("Cache-Control", "no-store"));
    let _ = req.respond(res);
}

fn read_small_json(req: &mut Request) -> Option<V> {
    let mut raw = Vec::new();
    if req
        .as_reader()
        .take(1048577)
        .read_to_end(&mut raw)
        .is_err()
        || raw.len() > 1048576
    {
        return None;
    }
    if raw.is_empty() {
        return Some(V::Null);
    }
    serde_json::from_slice::<V>(&raw).ok()
}

/* ---------- 浏览器无法直接解码的格式（APE / WMA / ALAC / AIFF）：随包 ffmpeg 转 FLAC 缓存 ---------- */

const TRANSCODE_EXTS: [&str; 5] = ["ape", "wma", "alac", "aiff", "aif"];
static TRANSCODE_LOCK: Mutex<()> = Mutex::new(());

fn needs_transcode(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| TRANSCODE_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}
/// 查找解码组件：优先 MUSICDOCK_FFMPEG 指定的路径，其次程序目录（或 tools 子目录）下的 ffmpeg.exe。
fn ffmpeg_exe() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("MUSICDOCK_FFMPEG") {
        let p = PathBuf::from(custom.trim());
        if !custom.trim().is_empty() && p.is_file() {
            return Some(p);
        }
    }
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    [dir.join("ffmpeg.exe"), dir.join("tools").join("ffmpeg.exe")]
        .into_iter()
        .find(|p| p.is_file())
}
fn transcode_dir() -> PathBuf {
    db::expand(&std::env::var("MUSICDOCK_HOME").unwrap_or_else(|_| "~/.musicdock".into()))
        .join("transcode")
}
/// 清理同一首歌旧版本（大小/修改时间变化后）的过期缓存。
fn clean_stale_transcode(dir: &Path, id: &str, keep: &Path) {
    let prefix = format!("{id}-");
    if let Ok(rd) = fs::read_dir(dir) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p == keep {
                continue;
            }
            if let Some(name) = p.file_name().and_then(|n| n.to_str())
                && name.starts_with(&prefix)
            {
                let _ = fs::remove_file(p);
            }
        }
    }
}
fn file_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
/// 返回可流式播放的 FLAC 缓存路径；首次播放时用 ffmpeg 解码生成，之后直接复用。
fn ensure_flac(src: &Path, id: &str) -> std::result::Result<PathBuf, String> {
    let meta = fs::metadata(src).map_err(|_| "原文件已被移动或删除".to_string())?;
    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let dir = transcode_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建播放缓存目录：{e}"))?;
    let target = dir.join(format!("{id}-{size:x}-{mtime:x}.flac"));
    if target.is_file() {
        clean_stale_transcode(&dir, id, &target);
        return Ok(target);
    }
    let _guard = TRANSCODE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if target.is_file() {
        clean_stale_transcode(&dir, id, &target);
        return Ok(target);
    }
    let exe = ffmpeg_exe().ok_or_else(|| {
        "缺少解码组件 ffmpeg.exe，无法播放 APE 等格式；请确认音乐坞安装目录里有 ffmpeg.exe".to_string()
    })?;
    let tmp = dir.join(format!(
        "{id}-{:x}-{}.tmp.flac",
        random(),
        std::process::id()
    ));
    let output = std::process::Command::new(&exe)
        .args(["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i"])
        .arg(src)
        .args([
            "-map",
            "0:a:0",
            "-vn",
            "-c:a",
            "flac",
            "-compression_level",
            "5",
            "-f",
            "flac",
        ])
        .arg(&tmp)
        .output()
        .map_err(|e| format!("无法启动解码组件 ffmpeg.exe：{e}"))?;
    let ok = output.status.success()
        && fs::metadata(&tmp).map(|m| m.len() > 0).unwrap_or(false);
    if !ok {
        let _ = fs::remove_file(&tmp);
        let detail = String::from_utf8_lossy(&output.stderr);
        let last = detail
            .lines()
            .rev()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("未知错误");
        return Err(format!("解码失败：{last}"));
    }
    if let Err(e) = fs::rename(&tmp, &target) {
        let _ = fs::remove_file(&tmp);
        if target.is_file() {
            return Ok(target);
        }
        return Err(format!("无法写入播放缓存：{e}"));
    }
    clean_stale_transcode(&dir, id, &target);
    Ok(target)
}
fn remove_transcode_for(ids: &[String]) {
    if ids.is_empty() {
        return;
    }
    let dir = transcode_dir();
    let Ok(rd) = fs::read_dir(&dir) else {
        return;
    };
    let paths: Vec<_> = rd.flatten().map(|e| e.path()).collect();
    for p in paths {
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if ids.iter().any(|id| name.starts_with(&format!("{id}-"))) {
            let _ = fs::remove_file(p);
        }
    }
}
fn transcode_stats() -> (u64, u64) {
    let mut files = 0u64;
    let mut bytes = 0u64;
    if let Ok(rd) = fs::read_dir(transcode_dir()) {
        for entry in rd.flatten() {
            if let Ok(meta) = entry.metadata()
                && meta.is_file()
            {
                files += 1;
                bytes += meta.len();
            }
        }
    }
    (files, bytes)
}
fn clear_transcode() -> (u64, u64) {
    let mut files = 0u64;
    let mut freed = 0u64;
    if let Ok(rd) = fs::read_dir(transcode_dir()) {
        for entry in rd.flatten() {
            let p = entry.path();
            if let Ok(meta) = entry.metadata()
                && meta.is_file()
                && fs::remove_file(&p).is_ok()
            {
                files += 1;
                freed += meta.len();
            }
        }
    }
    (files, freed)
}

/// 本地引用曲目的单曲接口：/api/localref/<id>/{stream,cover,reveal,tags,refresh-tags,lyrics,musictag}
fn localref_item_route(mut req: Request, st: &State, rest: &str, _q: &str) {
    let (id, action) = rest.split_once('/').unwrap_or((rest, ""));
    let Ok(item) = st.db.lock().unwrap().localref_item(id) else {
        return fail(req, 404, "索引里没有这首歌");
    };
    let path = PathBuf::from(s(&item["path"]));
    let method = req.method().as_str().to_owned();
    match (method.as_str(), action) {
        ("GET" | "HEAD", "stream") => {
            if !path.is_file() {
                return fail(req, 404, "原文件已被移动或删除");
            }
            if needs_transcode(&path) {
                return match ensure_flac(&path, id) {
                    Ok(flac) => send_file(req, &flac, "audio/flac"),
                    Err(e) => fail(req, 500, &e),
                };
            }
            if let Some(mime) = media::audio_mime(&path) {
                send_file(req, &path, mime)
            } else {
                fail(req, 404, "未知音频格式")
            }
        }
        ("GET", "cover") => {
            let data = st.db.lock().unwrap().localref_cover(id).ok().flatten();
            match data {
                Some((mime, bytes)) => {
                    let _ = req.respond(
                        Response::from_data(bytes)
                            .with_header(header("Content-Type", &mime))
                            .with_header(header("Cache-Control", "private, max-age=3600"))
                            .with_header(header("X-Content-Type-Options", "nosniff")),
                    );
                }
                None => fail(req, 404, "这首歌没有内嵌封面"),
            }
        }
        ("POST", "reveal") => {
            if path.is_file() {
                send_json(req, reveal(&path, true));
            } else {
                send_json(req, Err("原文件已被移动或删除，请重新扫描文件夹".into()));
            }
        }
        ("GET", "tags") => {
            if !path.is_file() {
                return fail(req, 404, "原文件已被移动或删除");
            }
            send_json(req, media::fields(&path));
        }
        ("POST", "tags") => {
            let Some(payload) = read_small_json(&mut req) else {
                return fail(req, 400, "请求格式无效");
            };
            if !path.is_file() {
                return fail(req, 404, "原文件已被移动或删除");
            }
            if let Err(e) = media::edit(&path, &payload) {
                return fail(req, 422, &e.to_string());
            }
            // 与下载歌曲一致：歌词同时写一份同名 .lrc；清空歌词时把旧 .lrc 一并删掉。
            if let Some(lrc) = payload["lyrics"]
                .as_str()
                .map(str::trim)
                .filter(|l| !l.is_empty())
                && payload["save_lrc"].as_bool() != Some(false)
            {
                let _ = fs::write(path.with_extension("lrc"), lrc);
            } else if payload["lyrics"].as_str() == Some("") {
                let _ = fs::remove_file(path.with_extension("lrc"));
            }
            let probed = localref::probe(&path);
            let source = if probed.lrc.trim().is_empty() { "" } else { "文件标签" };
            send_json(
                req,
                st.db
                    .lock()
                    .unwrap()
                    .localref_update_from_probe(id, &probed, source),
            );
        }
        ("POST", "refresh-tags") => {
            if !path.is_file() {
                return fail(req, 404, "原文件已被移动或删除");
            }
            let probed = localref::probe(&path);
            let source = if probed.lrc.trim().is_empty() { "" } else { "文件标签" };
            send_json(
                req,
                st.db
                    .lock()
                    .unwrap()
                    .localref_update_from_probe(id, &probed, source),
            );
        }
        ("POST", "lyrics") => {
            let Some(payload) = read_small_json(&mut req) else {
                return fail(req, 400, "请求格式无效");
            };
            let lrc = s(&payload["lrc"]).to_string();
            let translated = s(&payload["translated"]).to_string();
            let source = s(&payload["source"]).to_string();
            send_json(
                req,
                st.db
                    .lock()
                    .unwrap()
                    .localref_update_lrc(id, &lrc, &translated, &source),
            );
        }
        ("POST", "musictag") => {
            let Some(exe) = musictag_exe() else {
                return fail(req, 400, "没有找到 MusicTag.exe，请确认已安装在 D:\\tools\\MusicTag");
            };
            if !path.is_file() {
                return fail(req, 404, "原文件已被移动或删除");
            }
            match std::process::Command::new(&exe).arg(&path).spawn() {
                Ok(_) => send_json(req, Ok(json!({"ok": true, "path": exe, "file": path}))),
                Err(e) => fail(req, 400, &format!("无法启动 MusicTag：{e}")),
            }
        }
        _ => fail(req, 404, "无此操作"),
    }
}

fn api(st: &State, method: &str, path: &str, q: &str, body: V) -> Result<V> {
    let db = &st.db;
    match (method, path) {
        ("GET", "health") => {
            let jobs = st.jobs.lock().unwrap().snapshot();
            let db = db.lock().unwrap();
            let cfg = db.settings()?;
            Ok(
                json!({"app":"MusicDock","app_cn":"音乐坞","version":env!("CARGO_PKG_VERSION"),"uptime":st.start.elapsed().as_secs(),
              "sources":sources::list(&serde_json::from_str(sources::SITES)?).len(),"active_jobs":sources::list(&jobs["active"]).len(),
              "library":db.stats()?,"music_dir":cfg["save_dir"],"mirror_enabled":cfg["mirror_enabled"]}),
            )
        }
        ("GET", "sources") => Ok(json!({"sources":serde_json::from_str::<V>(sources::SITES)?})),
        ("GET", "settings") => db.lock().unwrap().settings(),
        ("PUT", "settings") => db.lock().unwrap().update(&body),
        ("POST", "open-folder") => {
            let cfg = db.lock().unwrap().settings()?;
            reveal(Path::new(s(&cfg["save_dir"])), false)
        }
        ("GET", "localref") => db.lock().unwrap().localref_list(),
        ("POST", "localref/import") => {
            let raw = s(&body["path"]).trim().to_string();
            if raw.is_empty() {
                return Err("缺少文件夹路径".into());
            }
            let root = PathBuf::from(&raw);
            if !root.is_dir() {
                return Err("所选文件夹不存在或无法访问".into());
            }
            // 先在锁外扫描磁盘并读取标签，避免长时间占着索引库影响正在播放的歌曲。
            let scanned = localref::scan(&root);
            let root_key = localref::root_key(&root);
            let existing = db.lock().unwrap().localref_existing(&root_key)?;
            let mut probed = std::collections::HashMap::new();
            let mut failed_items = Vec::new();
            for item in &scanned {
                let prev = existing.get(&item.rel_path);
                let unchanged = prev
                    .map(|(size, mtime, _, _)| *size == item.size && *mtime == item.mtime)
                    .unwrap_or(false);
                if unchanged {
                    // 旧索引回填：一是旧版给 APE 建索引时没提取 APEv2 封面；二是旧库还没有标签状态。
                    let (cover_missing, tag_unknown) = prev
                        .map(|(_, _, has, state)| (!*has, state.is_empty()))
                        .unwrap_or((false, false));
                    if (tag_unknown || (item.ext == "ape" && cover_missing)) && item.abs.is_file() {
                        let p = localref::probe(&item.abs);
                        if tag_unknown || p.cover.is_some() {
                            probed.insert(item.rel_path.clone(), p);
                        }
                    }
                    continue;
                }
                if !item.abs.is_file() {
                    failed_items.push(json!({"name": item.name, "reason": "文件无法读取"}));
                    continue;
                }
                probed.insert(item.rel_path.clone(), localref::probe(&item.abs));
            }
            let mut result = db.lock().unwrap().localref_apply(&root, &scanned, &probed)?;
            result["failed"] = json!(failed_items.len());
            result["failedItems"] = json!(failed_items);
            Ok(result)
        }
        ("POST", "localref/remove") => {
            let (result, ids) = {
                let mut db = db.lock().unwrap();
                if let Some(root) = body["root"].as_str().map(str::trim).filter(|v| !v.is_empty()) {
                    let key = localref::root_key(Path::new(root));
                    let ids = db.localref_ids_for(&key)?;
                    (db.localref_remove_root(&key)?, ids)
                } else if let Some(ids) = body["ids"].as_array() {
                    let ids: Vec<String> = ids
                        .iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect();
                    if ids.is_empty() {
                        return Err("缺少要移除的条目".into());
                    }
                    let res = db.localref_remove_ids(&ids)?;
                    (res, ids)
                } else {
                    return Err("缺少要移除的条目".into());
                }
            };
            // 移除索引时顺手清掉对应的播放转码缓存。
            remove_transcode_for(&ids);
            Ok(result)
        }
        ("GET", "localref/cache") => {
            let (files, bytes) = transcode_stats();
            Ok(json!({
                "files": files,
                "bytes": bytes,
                "dir": transcode_dir().to_string_lossy(),
            }))
        }
        ("POST", "localref/cache-clear") => {
            let (files, freed) = clear_transcode();
            Ok(json!({"removed": files, "freed": freed}))
        }
        // 批量把选中的本地原文件一次交给 MusicTag（它支持多文件参数，同窗口批量匹配/保存）。
        ("POST", "localref/musictag") => {
            let Some(exe) = musictag_exe() else {
                return Err("没有找到 MusicTag.exe，请确认已安装在 D:\\tools\\MusicTag".into());
            };
            let ids: Vec<String> = body["ids"]
                .as_array()
                .map(|list| {
                    list.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            if ids.is_empty() {
                return Err("缺少要交给 MusicTag 的歌曲".into());
            }
            let mut paths: Vec<PathBuf> = Vec::new();
            {
                let db = db.lock().unwrap();
                for id in &ids {
                    if let Ok(item) = db.localref_item(id) {
                        let path = PathBuf::from(s(&item["path"]));
                        if path.is_file() && !paths.contains(&path) {
                            paths.push(path);
                        }
                    }
                }
            }
            if paths.is_empty() {
                return Err("所选歌曲的原文件都不存在，请重新扫描文件夹".into());
            }
            let count = paths.len();
            let child = std::process::Command::new(&exe)
                .args(&paths)
                .spawn()
                .map_err(|e| format!("无法启动 MusicTag：{e}"))?;
            *st.musictag.lock().unwrap() = Some(child);
            Ok(json!({
                "ok": true,
                "count": count,
                "exe": exe.to_string_lossy(),
                "files": paths.iter().map(|p| p.to_string_lossy().to_string()).collect::<Vec<_>>(),
            }))
        }
        // 自动读回：检查这些歌曲的原文件是否被外部工具（MusicTag）改过，变了就重读标签并刷新索引。
        ("POST", "localref/reload-changed") => {
            let ids: Vec<String> = body["ids"]
                .as_array()
                .map(|list| {
                    list.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let force = body["force"].as_bool().unwrap_or(false);
            let mut work: Vec<(String, PathBuf)> = Vec::new();
            {
                let db = db.lock().unwrap();
                for id in &ids {
                    if let Ok(item) = db.localref_item(id) {
                        work.push((id.clone(), PathBuf::from(s(&item["path"]))));
                    }
                }
            }
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            let mut updated = Vec::new();
            let mut checked = 0usize;
            for (id, path) in work {
                checked += 1;
                let Ok(meta) = fs::metadata(&path) else {
                    continue;
                };
                let size = meta.len() as i64;
                let mtime = file_mtime_ms(&meta);
                let (old_size, old_mtime) = {
                    let db = db.lock().unwrap();
                    match db.localref_item(&id) {
                        Ok(item) => (
                            item["size"].as_i64().unwrap_or(0),
                            item["lastModified"].as_i64().unwrap_or(0),
                        ),
                        Err(_) => continue,
                    }
                };
                if !force && size == old_size && mtime == old_mtime {
                    continue;
                }
                // 文件刚被写入还没稳定（外部工具可能正在写盘），下一轮再读。
                if !force && now_ms - mtime < 600 {
                    continue;
                }
                let probed = localref::probe(&path);
                let source = if probed.lrc.trim().is_empty() { "" } else { "文件标签" };
                let db = db.lock().unwrap();
                if let Ok(item) = db.localref_update_from_probe(&id, &probed, source) {
                    updated.push(item);
                }
            }
            let running = st
                .musictag
                .lock()
                .unwrap()
                .as_mut()
                .map(|child| matches!(child.try_wait(), Ok(None)))
                .unwrap_or(false);
            Ok(json!({
                "updated": updated,
                "checked": checked,
                "running": running,
            }))
        }
        ("POST", "localref/open-root") => {
            let path = s(&body["path"]).trim().to_string();
            let key = localref::root_key(Path::new(&path));
            if path.is_empty() || !db.lock().unwrap().localref_root_exists(&key)? {
                return Err("这个文件夹不在引用列表里".into());
            }
            reveal(Path::new(&path), false)
        }
        ("GET", "library") => db.lock().unwrap().library(
            param(q, "q").trim(),
            param(q, "limit").parse().unwrap_or(200),
        ),
        ("POST", "playlist") => {
            let (mut v, tracks) = sources::playlist(s(&body["url"]))?;
            v["tracks"] = db.lock().unwrap().remember(tracks)?;
            Ok(v)
        }
        ("GET", "charts") => sources::charts(),
        ("GET", "chart") => {
            let source = param(q, "source");
            let id = param(q, "id");
            let limit = param(q, "limit").parse::<usize>().unwrap_or(30);
            let (name, tracks) = sources::chart(&source, &id, limit)?;
            let tracks = db.lock().unwrap().remember(tracks)?;
            Ok(json!({"source": source, "id": id, "name": name, "tracks": tracks}))
        }
        ("GET", "musictag") => match musictag_exe() {
            Some(path) => Ok(json!({"available": true, "path": path})),
            None => Ok(json!({"available": false, "path": ""})),
        },
        ("POST", "musictag") => {
            let Some(exe) = musictag_exe() else {
                return Err("没有找到 MusicTag.exe，请确认已安装在 D:\\tools\\MusicTag".into());
            };
            let target = if let Some(id) = body["id"].as_i64() {
                let item = db
                    .lock()
                    .unwrap()
                    .item(id)
                    .map_err(|_| "曲库里没有这首歌，请刷新曲库后再试".to_string())?;
                let path = PathBuf::from(s(&item["path"]));
                if !path.is_file() {
                    return Err("音频文件已被移动或删除".into());
                }
                path
            } else {
                return Err("缺少歌曲编号".into());
            };
            std::process::Command::new(&exe)
                .arg(&target)
                .spawn()
                .map_err(|e| format!("无法启动 MusicTag：{e}"))?;
            Ok(json!({"ok": true, "path": exe, "file": target}))
        }
        ("GET", "downloads") => Ok(st.jobs.lock().unwrap().snapshot()),
        ("POST", "downloads") => {
            let items = sources::list(&body["items"]);
            if !(1..=100).contains(&items.len()) {
                return Err("一次请选择 1 到 100 首".into());
            }
            let tracks: Vec<_> = {
                let db = db.lock().unwrap();
                items
                    .iter()
                    .filter_map(|item| db.track(s(&item["uid"])).ok())
                    .collect()
            };
            if tracks.is_empty() {
                return Err("搜索结果已过期，请重新搜索".into());
            }
            Ok(st
                .jobs
                .lock()
                .unwrap()
                .enqueue(tracks, body["quality"].as_str().unwrap_or("lossless")))
        }
        ("DELETE", p) if p.starts_with("downloads/") => st.jobs.lock().unwrap().cancel(&p[10..]),
        _ => Err("无此操作".into()),
    }
}
pub fn handle(mut req: Request, st: &State) {
    let (raw, q) = req.url().split_once('?').unwrap_or((req.url(), ""));
    let Some(local) = raw.strip_prefix(&st.prefix) else {
        return fail(req, 403, "禁止访问");
    };
    if value(&req, "Host") != st.host {
        return fail(req, 403, "禁止访问");
    }
    let method = req.method().as_str().to_owned();
    if method == "GET" || method == "HEAD" {
        if local.is_empty() {
            return asset(req, &st.web, "index.html");
        }
        if let Some(name) = local.strip_prefix("static/") {
            let name = name.to_owned();
            return asset(req, &st.web, &name);
        }
    }
    if method == "POST" && local == "desktop/file-tags" {
        let mut body = Vec::new();
        if req
            .as_reader()
            .take(1048577)
            .read_to_end(&mut body)
            .is_err()
            || body.len() > 1048576
        {
            return fail(req, 413, "请求体过大");
        }
        let filename = String::from_utf8_lossy(&body);
        let path = Path::new(filename.as_ref());
        let tags = if path.is_absolute() && path.is_file() && media::audio_mime(path).is_some() {
            media::tags(path).unwrap_or_else(|_| json!({}))
        } else {
            json!({})
        };
        return send_json(req, Ok(tags));
    }
    if method == "POST" && local == "tags/edit" {
        let q = q.to_owned();
        return tags_edit(req, st, &q);
    }
    if method == "POST" && local == "tags/read" {
        let q = q.to_owned();
        return tags_read(req, st, &q);
    }
    if method == "POST" && local == "musictag/stage" {
        let q = q.to_owned();
        return musictag_stage(req, &q);
    }
    if method == "GET" && local == "musictag/stage" {
        let q = q.to_owned();
        return musictag_stage_info(req, &q);
    }
    if method == "GET" && local == "musictag/stage/file" {
        let q = q.to_owned();
        return musictag_stage_file(req, &q);
    }
    let Some(path) = local.strip_prefix("api/") else {
        return fail(req, 404, "接口不存在");
    };
    let (path, q) = (path.to_owned(), q.to_owned());
    if let Some(id) = path.strip_prefix("local/") {
        let file = st.local.lock().unwrap().get(id).cloned();
        let Some(file) = file else {
            return fail(req, 404, "文件不存在");
        };
        let mime = media::audio_mime(&file).unwrap_or("text/plain; charset=utf-8");
        return send_file(req, &file, mime);
    }
    if let Some(rest) = path.strip_prefix("localref/")
        && !matches!(
            rest,
            "import"
                | "remove"
                | "open-root"
                | "cache"
                | "cache-clear"
                | "musictag"
                | "reload-changed"
        )
    {
        // 集合级操作（导入 / 移除 / 打开来源目录）交给 api()，其余按单曲 ID 路由。
        return localref_item_route(req, st, rest, &q);
    }
    if let Some(rest) = path.strip_prefix("library/") {
        return library(req, st, rest, &q);
    }
    if method == "GET" {
        if path == "events" {
            let _ = updates(req, &st.jobs);
            return;
        }
        if matches!(path.as_str(), "search" | "search/stream") {
            let _ = search(req, st, &q, path.ends_with("/stream"));
            return;
        }
        if let Some((op, key)) = path.split_once('/')
            && matches!(op, "artwork" | "preview" | "lyrics" | "track")
        {
            let Ok(t) = st.db.lock().unwrap().track(&decode(key)) else {
                return fail(req, 404, "搜索结果已过期");
            };
            return match op {
                "preview" => preview(req, t),
                "artwork" => image_reply(req, media::cover(&t.0, false), None),
                "lyrics" => send_json(req, Ok(json!({"track":t.0,"lyrics":lyrics(&st.db,&t.0)}))),
                _ => send_json(req, Ok(json!({"track":t.0}))),
            };
        }
    }
    let mut body = Vec::new();
    if req
        .as_reader()
        .take(1048577)
        .read_to_end(&mut body)
        .is_err()
        || body.len() > 1048576
    {
        return fail(req, 413, "请求体过大");
    }
    let payload = if body.is_empty() {
        V::Null
    } else if let Ok(v) = serde_json::from_slice(&body) {
        v
    } else {
        return fail(req, 400, "请求格式无效");
    };
    send_json(req, api(st, &method, &path, &q, payload))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn seek() {
        assert_eq!(range("bytes=2-20", 8), Some((2, 7)));
        assert_eq!(range("bytes=-4", 8), Some((4, 7)));
        assert_eq!(range("bytes=4-", 8), Some((4, 7)));
        for x in [
            "bytes=0-1,3-7",
            "bytes=-0",
            "bytes=30-",
            "bytes=3-1",
            "bytes=-",
        ] {
            assert_eq!(range(x, 8), None)
        }
        assert_eq!(range("bytes=0-", 0), None);
    }
}
