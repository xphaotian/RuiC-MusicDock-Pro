// Windows / Linux 原生窗口外壳：系统 WebView（WebView2 / WebKitGTK）。
use crate::*;
use serde_json::{Value as V, json};
use std::collections::HashMap;
use tao::{
    dpi::LogicalSize,
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget},
    window::{Fullscreen, Window, WindowBuilder, WindowId},
};
use unicode_normalization::UnicodeNormalization;
use wry::{DragDropEvent, NewWindowResponse, PageLoadEvent, Rect, WebView, WebViewBuilder};

const SITES: &str = include_str!("../sites.json");

enum UserEvent {
    Bridge {
        id: u64,
        action: String,
        key: String,
        keyword: String,
        text: String,
        next: String,
        playing: bool,
        /// 布尔开关参数（目前用于 fullscreen 的 on）。
        flag: bool,
    },
    Dropped {
        paths: Vec<PathBuf>,
    },
    Toolbar {
        key: String,
        action: String,
    },
    AccountNav {
        key: String,
        url: String,
    },
    AccountLoad {
        key: String,
        url: String,
        finished: bool,
    },
    /// 系统托盘菜单 / 图标点击（show / toggle / next / prev / stop / lyrics / quit）。
    Tray(String),
    /// 拖动桌面歌词条（end=true 表示松开）。
    LyricsDrag {
        x: i32,
        y: i32,
        end: bool,
    },
    /// 桌面歌词页面加载完成，可以接收当前歌词了。
    LyricsReady,
    /// 桌面歌词控制面板展开 / 收起：外壳据此把歌词窗向上加高或还原，歌词条位置保持不动。
    LyricsPanel {
        open: bool,
    },
    /// 桌面歌词面板上的「主界面」：把主窗口唤回前台。
    LyricsShowMain,
    /// 桌面歌词面板上的「隐藏」：收起歌词窗。
    LyricsHide,
    /// 桌面歌词不透明度（30–100）：对歌词窗做整体分层透明（SetLayeredWindowAttributes）。
    LyricsOpacity {
        percent: u8,
    },
}

struct Account {
    window: Window,
    toolbar: WebView,
    page: WebView,
    scan: bool,
    url: String,
}

/// 桌面悬浮歌词条：无边框、置顶、圆角的不透明深色玻璃小窗（不占任务栏）。
struct DesktopLyrics {
    window: Window,
    page: WebView,
    /// 控制面板是否处于展开状态（展开时窗口向上加高 PANEL_H，歌词条仍贴着底边）。
    panel_open: bool,
    /// 当前不透明度（25–100）。tao 在显示/隐藏窗口时会重写扩展样式并清掉 WS_EX_LAYERED，
    /// 所以每次显示或改尺寸后都要按这个值把分层透明重新贴回去。
    opacity: u8,
}

struct AppState {
    root: String,
    sites: V,
    proxy: EventLoopProxy<UserEvent>,
    main_id: WindowId,
    main_window: Window,
    main: WebView,
    local: server::LocalFiles,
    file_keys: HashMap<String, PathBuf>,
    accounts: HashMap<String, Account>,
    contexts: HashMap<String, &'static mut wry::WebContext>,
    desktop_lyrics: Option<DesktopLyrics>,
    lyrics_drag: Option<(f64, f64, i32, i32)>,
    #[cfg(windows)]
    tray: Option<tray_icon::TrayIcon>,
    /// 只有托盘菜单的「退出」才真正结束进程；点主窗口 X 只是隐藏到托盘。
    quitting: bool,
    /// 最近一次告知前端的原生全屏状态，用于从别的途径（Win+↓ 等）退出全屏时反向同步。
    fs_reported: bool,
    /// 最近一次告知前端的最大化状态（无边框窗口自绘标题栏的「最大化/还原」图标）。
    max_reported: bool,
}

pub fn run(url: String, local: server::LocalFiles) -> Result<()> {
    // 第一个实例创建「唤回事件」，事件循环跑起来后由后台线程等待它；
    // 之后再次启动的实例只负责 SetEvent，让已有实例在自己的事件循环线程里调用 show_main()。
    #[cfg(windows)]
    let wake_event: *mut std::ffi::c_void = {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn CreateMutexW(
                attrs: *mut std::ffi::c_void,
                owner: i32,
                name: *const u16,
            ) -> *mut std::ffi::c_void;
            fn GetLastError() -> u32;
            fn CreateEventW(
                attrs: *mut std::ffi::c_void,
                manual_reset: i32,
                initial_state: i32,
                name: *const u16,
            ) -> *mut std::ffi::c_void;
            fn SetEvent(event: *mut std::ffi::c_void) -> i32;
            fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
        }
        // 默认全局单实例；MUSICDOCK_INSTANCE 可改锁名，方便并行跑测试实例。
        let instance = std::env::var("MUSICDOCK_INSTANCE")
            .ok()
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| "MusicDockSingleInstance".to_string());
        let wake_name: Vec<u16> = format!("Local\\MusicDockWake-{instance}\0")
            .encode_utf16()
            .collect();
        let wake = unsafe { CreateEventW(std::ptr::null_mut(), 0, 0, wake_name.as_ptr()) };
        let name: Vec<u16> = format!("Local\\{instance}\0").encode_utf16().collect();
        let handle = unsafe { CreateMutexW(std::ptr::null_mut(), 0, name.as_ptr()) };
        if !handle.is_null() && unsafe { GetLastError() } == 183 {
            // 已有实例在运行：通知它把窗口唤回前台（即使之前被收进了托盘）。
            // 不在本进程里直接 ShowWindow：tao 会缓存窗口可见性标志，绕过它会让之后的「关闭到托盘」失效。
            if !wake.is_null() {
                unsafe {
                    SetEvent(wake);
                    CloseHandle(wake);
                }
            }
            return Ok(());
        }
        // 句柄故意不关闭，随进程退出由系统回收，保持单实例锁。
        wake
    };
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::Com::{COINIT_APARTMENTTHREADED, CoInitializeEx};
        let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
    }
    let root = url.clone();
    let sites: V = serde_json::from_str(SITES)?;
    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    // 媒体键（键盘上的 播放/暂停、上一首、下一首、停止）全局生效，即使窗口藏在托盘里。
    #[cfg(windows)]
    spawn_media_hotkeys(proxy.clone());
    #[cfg(windows)]
    if !wake_event.is_null() {
        let wake_proxy = proxy.clone();
        let raw = wake_event as usize;
        std::thread::spawn(move || {
            #[link(name = "kernel32")]
            unsafe extern "system" {
                fn WaitForSingleObject(handle: *mut std::ffi::c_void, ms: u32) -> u32;
            }
            let handle = raw as *mut std::ffi::c_void;
            // 进程退出时该线程随进程结束；事件为自动复位，一次信号对应一次唤回。
            while unsafe { WaitForSingleObject(handle, 0xFFFF_FFFF) } == 0 {
                let _ = wake_proxy.send_event(UserEvent::Tray("show".into()));
            }
        });
    }
    let window = WindowBuilder::new()
        .with_title("音乐坞")
        .with_inner_size(LogicalSize::new(1280.0, 820.0))
        .with_min_inner_size(LogicalSize::new(800.0, 585.0));
    // Windows 主窗口去掉系统白色标题栏，改由页面顶栏自绘拖动区与最小化/最大化/关闭按钮；
    // 其余平台沿用系统标题栏（页面里的自绘按钮只在 window.musicDock.win 时出现）。
    #[cfg(windows)]
    let window = window.with_decorations(false);
    let window = window.build(&event_loop)?;
    let main_id = window.id();
    let data_base = db::expand(&std::env::var("MUSICDOCK_HOME").unwrap_or("~/.musicdock".into()));
    let main_dir = data_base.join("webview").join("main");
    let _ = fs::create_dir_all(&main_dir);
    let main_ctx: &'static mut wry::WebContext =
        Box::leak(Box::new(wry::WebContext::new(Some(main_dir))));
    let main = build_main(&window, &root, &proxy, main_ctx)?;
    #[cfg(windows)]
    let tray = build_tray(&proxy);
    debug_log(&format!("tray built: {}", tray.is_some()));
    let state = AppState {
        root,
        sites,
        proxy,
        main_id,
        main_window: window,
        main,
        local,
        file_keys: HashMap::new(),
        accounts: HashMap::new(),
        contexts: HashMap::new(),
        desktop_lyrics: None,
        lyrics_drag: None,
        #[cfg(windows)]
        tray,
        quitting: false,
        fs_reported: false,
        max_reported: false,
    };
    let mut state = Some(state);
    event_loop.run(move |event, target, control_flow| {
        let Some(st) = state.as_mut() else {
            *control_flow = ControlFlow::Exit;
            return;
        };
        *control_flow = ControlFlow::Wait;
        match event {
            Event::WindowEvent {
                window_id,
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if window_id == st.main_id {
                    let has_tray = {
                        #[cfg(windows)]
                        {
                            st.tray.is_some()
                        }
                        #[cfg(not(windows))]
                        {
                            false
                        }
                    };
                    debug_log(&format!(
                        "close requested quitting={} has_tray={}",
                        st.quitting, has_tray
                    ));
                    if st.quitting || !has_tray {
                        st.shutdown();
                        *control_flow = ControlFlow::Exit;
                    } else {
                        // 点右上角 X：收进系统托盘，音乐与本地服务继续运行。
                        st.hide_main();
                    }
                } else if st
                    .desktop_lyrics
                    .as_ref()
                    .map(|lyrics| lyrics.window.id() == window_id)
                    .unwrap_or(false)
                {
                    // Alt+F4 之类关掉歌词窗：只隐藏，不销毁，下次打开还是同一块窗口。
                    if let Some(lyrics) = &st.desktop_lyrics {
                        lyrics.window.set_visible(false);
                    }
                    st.notify_lyrics_state(false);
                } else if let Some(key) = st
                    .accounts
                    .iter()
                    .find(|(_, account)| account.window.id() == window_id)
                    .map(|(key, _)| key.clone())
                {
                    st.accounts.remove(&key);
                }
            }
            Event::WindowEvent {
                window_id,
                event: WindowEvent::Resized(size),
                ..
            } => {
                if window_id == st.main_id {
                    // 原生全屏被系统途径改变时（如 Win+↓），把状态同步回前端。
                    let fs_on = st.main_window.fullscreen().is_some();
                    if fs_on != st.fs_reported {
                        st.fs_reported = fs_on;
                        let script = format!(
                            "window.dispatchEvent(new CustomEvent('mdFullscreen', {{detail: {{on: {fs_on}}}}}));"
                        );
                        let _ = st.main.evaluate_script(&script);
                    }
                    // 最大化 / 还原（含双击拖动区、Win+↑ 等系统途径）同步给自绘标题栏的图标。
                    if !fs_on {
                        st.push_win_state();
                    }
                } else if st
                    .desktop_lyrics
                    .as_ref()
                    .is_some_and(|lyrics| lyrics.window.id() == window_id)
                {
                    // 面板开合、缩放变化或换屏后，按新的物理尺寸重新贴合圆角区域。
                    #[cfg(windows)]
                    if let Some(lyrics) = &st.desktop_lyrics {
                        apply_rounded_region(&lyrics.window, LYRICS_RADIUS);
                    }
                } else if let Some(account) = st.accounts.values().find(|a| a.window.id() == window_id) {
                    let scale = account.window.scale_factor();
                    let logical = size.to_logical::<f64>(scale);
                    let _ = account
                        .toolbar
                        .set_bounds(rect(0.0, 0.0, logical.width, 56.0));
                    let _ = account.page.set_bounds(rect(
                        0.0,
                        56.0,
                        logical.width,
                        (logical.height - 56.0).max(1.0),
                    ));
                }
            }
            Event::UserEvent(event) => match event {
                UserEvent::Bridge {
                    id,
                    action,
                    key,
                    keyword,
                    text,
                    next,
                    playing,
                    flag,
                } => st.bridge(target, id, &action, &key, &keyword, &text, &next, playing, flag),
                UserEvent::Tray(command) => {
                    debug_log(&format!("tray command: {command}"));
                    if command == "quit" {
                        st.quitting = true;
                        st.shutdown();
                        *control_flow = ControlFlow::Exit;
                    } else if command == "show" {
                        st.show_main();
                    } else if command == "lyrics" {
                        match st.desktop_lyrics_toggle(target) {
                            Ok(on) => debug_log(&format!("desktop lyrics on={on}")),
                            Err(e) => debug_log(&format!("desktop lyrics error: {e}")),
                        }
                    } else {
                        let method = match command.as_str() {
                            "toggle" => "toggle",
                            "next" => "next",
                            "prev" => "prev",
                            "stop" => "stop",
                            _ => "",
                        };
                        if !method.is_empty() {
                            let script = format!(
                                "window.musicDockTray && window.musicDockTray.{method}();"
                            );
                            let _ = st.main.evaluate_script(&script);
                        }
                    }
                }
                UserEvent::LyricsDrag { x, y, end } => {
                    if end {
                        st.lyrics_drag = None;
                    } else if let Some(lyrics) = &st.desktop_lyrics {
                        if st.lyrics_drag.is_none() {
                            if let Ok(pos) = lyrics.window.outer_position() {
                                st.lyrics_drag = Some((x as f64, y as f64, pos.x, pos.y));
                            }
                        } else if let Some((sx, sy, wx, wy)) = st.lyrics_drag {
                            let scale = lyrics.window.scale_factor();
                            let nx = wx + ((x as f64 - sx) * scale).round() as i32;
                            let ny = wy + ((y as f64 - sy) * scale).round() as i32;
                            lyrics
                                .window
                                .set_outer_position(tao::dpi::PhysicalPosition::new(nx, ny));
                        }
                    }
                }
                UserEvent::Dropped { paths } => st.open_paths(paths),
                UserEvent::LyricsReady => {
                    #[cfg(windows)]
                    if let Some(lyrics) = &st.desktop_lyrics {
                        style_lyrics_window(&lyrics.window, lyrics.opacity);
                    }
                    st.push_current_lyrics();
                }
                UserEvent::LyricsPanel { open } => {
                    st.set_lyrics_panel(open);
                }
                UserEvent::LyricsShowMain => {
                    // 从歌词面板回主界面：顺手收起面板，主窗口唤回前台并聚焦。
                    st.set_lyrics_panel(false);
                    st.show_main();
                }
                UserEvent::LyricsHide => {
                    st.set_lyrics_panel(false);
                    if let Some(lyrics) = &st.desktop_lyrics {
                        lyrics.window.set_visible(false);
                    }
                    st.notify_lyrics_state(false);
                }
                UserEvent::LyricsOpacity { percent } => {
                    #[cfg(windows)]
                    if let Some(lyrics) = &mut st.desktop_lyrics {
                        lyrics.opacity = percent.clamp(25, 100);
                        apply_layered_alpha(&lyrics.window, lyrics.opacity);
                    }
                    #[cfg(not(windows))]
                    let _ = percent;
                }
                UserEvent::Toolbar { key, action } => st.toolbar(&key, &action),
                UserEvent::AccountNav { key, url } => {
                    if let Some(account) = st.accounts.get_mut(&key) {
                        account.url = url;
                    }
                    st.update_toolbar(&key);
                }
                UserEvent::AccountLoad { key, url, finished } => {
                    if let Some(account) = st.accounts.get_mut(&key) {
                        account.url = url;
                    }
                    st.update_toolbar(&key);
                    if finished {
                        let site = st.sites.get(&key).cloned();
                        let should_scan = st
                            .accounts
                            .get(&key)
                            .map(|a| {
                                a.scan
                                    && site
                                        .as_ref()
                                        .map(|site_val| {
                                            !s(&site_val["selector"]).is_empty()
                                                && host_of(s(&site_val["url"])) == host_of(&a.url)
                                        })
                                        .unwrap_or(false)
                            })
                            .unwrap_or(false);
                        if should_scan
                            && let (Some(site), Some(account)) = (site, st.accounts.get_mut(&key))
                        {
                            account.scan = false;
                            let script = scan_script(&site);
                            let _ = account.page.evaluate_script(&script);
                        }
                    }
                }
            },
            Event::LoopDestroyed => {
                // 主窗口退出时一并结束本地服务与所有账户窗口。
                st.shutdown();
                state = None;
            }
            _ => {}
        }
    });
    #[allow(unreachable_code)]
    Ok(())
}

fn debug_log(message: &str) {
    if std::env::var_os("MUSICDOCK_DEBUG_LOG").is_none() {
        return;
    }
    let base = db::expand(&std::env::var("MUSICDOCK_HOME").unwrap_or("~/.musicdock".into()));
    let _ = fs::create_dir_all(&base);
    if let Ok(mut file) = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(base.join("shell.log"))
    {
        let _ = writeln!(file, "{message}");
    }
}

fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
    Rect {
        position: wry::dpi::LogicalPosition::new(x, y).into(),
        size: wry::dpi::LogicalSize::new(width, height).into(),
    }
}

fn bridge_js() -> String {
    // 仅 Windows 去掉系统标题栏（页面顶栏自绘最小化/最大化/关闭与拖动区）。
    let chrome = if cfg!(windows) { "true" } else { "false" };
    r#"(() => {
  const pending = new Map(); let seq = 0; const listeners = [];
  window.__dockResolve = (id, ok, value, error) => {
    const p = pending.get(id); if (!p) return; pending.delete(id);
    if (ok) p.resolve(value); else p.reject(new Error(error || "操作失败"));
  };
  const call = (action, payload) => new Promise((resolve, reject) => {
    const id = ++seq; pending.set(id, {resolve, reject});
    window.ipc.postMessage(JSON.stringify(Object.assign({id, action}, payload || {})));
  });
  window.addEventListener("mdPlaylist", e => listeners.forEach(fn => { try { fn(e.detail); } catch (_) {} }));
  const lyricListeners = [];
  window.addEventListener("mdDesktopLyrics", e => lyricListeners.forEach(fn => { try { fn(e.detail); } catch (_) {} }));
  window.musicDock = Object.freeze({
    mac: false,
    win: __CHROME__,
    tags: file => call("tags", {key: file.name.normalize("NFC") + ":" + file.size}),
    open: key => call("open", {key}),
    openSearch: (key, keyword) => call("openSearch", {key, keyword: keyword || ""}),
    clear: key => call("clear", {key}),
    pickFiles: () => call("pickFiles", {}),
    pickFolder: () => call("pickFolder", {}),
    onPlaylist: fn => listeners.push(fn),
    lyrics: (text, next, playing) => call("lyrics", {text: text || "", next: next || "", playing: Boolean(playing)}),
    toggleDesktopLyrics: () => call("toggleLyrics", {}),
    setFullscreen: on => call("fullscreen", {on: Boolean(on)}),
    winControl: action => call("win", {key: action}),
    winDrag: () => call("win", {key: "drag"}),
    onDesktopLyrics: fn => lyricListeners.push(fn)
  });
})();"#
    .replace("__CHROME__", chrome)
}

fn build_main(
    window: &Window,
    root: &str,
    proxy: &EventLoopProxy<UserEvent>,
    ctx: &'static mut wry::WebContext,
) -> Result<WebView> {
    let ipc = proxy.clone();
    let drag = proxy.clone();
    let nav_root = root.to_string();
    let init_script = bridge_js();
    let builder = WebViewBuilder::new_with_web_context(ctx)
        .with_url(root)
        .with_autoplay(true)
        .with_initialization_script(&init_script)
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            if let Ok(v) = serde_json::from_str::<V>(req.body()) {
                let _ = ipc.send_event(UserEvent::Bridge {
                    id: v["id"].as_u64().unwrap_or(0),
                    action: s(&v["action"]).to_string(),
                    key: s(&v["key"]).to_string(),
                    keyword: s(&v["keyword"]).to_string(),
                    text: s(&v["text"]).to_string(),
                    next: s(&v["next"]).to_string(),
                    playing: v["playing"].as_bool().unwrap_or(false),
                    flag: v["on"].as_bool().unwrap_or(false),
                });
            }
        })
        .with_drag_drop_handler(move |event| {
            if let DragDropEvent::Drop { paths, .. } = event {
                let _ = drag.send_event(UserEvent::Dropped { paths });
            }
            true
        })
        .with_navigation_handler(move |url| url.starts_with(&nav_root) || url == "about:blank")
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_permission_handler(|_| wry::PermissionResponse::Deny);
    #[cfg(windows)]
    let builder = {
        use wry::WebViewBuilderExtWindows;
        match std::env::var("MUSICDOCK_DEVTOOLS_PORT") {
            Ok(port) if !port.is_empty() => {
                builder.with_additional_browser_args(format!("--remote-debugging-port={port}"))
            }
            _ => builder,
        }
    };
    #[cfg(windows)]
    {
        builder.build(window).map_err(|e| e.to_string().into())
    }
    #[cfg(target_os = "linux")]
    {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        let vbox = window.default_vbox().ok_or("窗口初始化失败")?;
        builder.build_gtk(vbox).map_err(|e| e.to_string().into())
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = window;
        Err("当前平台不支持原生外壳".into())
    }
}

impl AppState {
    fn resolve(&self, id: u64, result: Result<V>) {
        let script = match result {
            Ok(v) => format!("window.__dockResolve({id}, true, {}, null);", v),
            Err(e) => format!(
                "window.__dockResolve({id}, false, null, {});",
                json!(e.to_string())
            ),
        };
        let _ = self.main.evaluate_script(&script);
    }
    #[allow(clippy::too_many_arguments)]
    fn bridge(
        &mut self,
        target: &EventLoopWindowTarget<UserEvent>,
        id: u64,
        action: &str,
        key: &str,
        keyword: &str,
        text: &str,
        next: &str,
        playing: bool,
        flag: bool,
    ) {
        match action {
            "lyrics" => {
                self.push_lyrics(text, next, playing);
                self.resolve(id, Ok(json!(true)));
            }
            "fullscreen" => match self.set_fullscreen(flag) {
                Ok(on) => self.resolve(id, Ok(json!({"on": on}))),
                Err(error) => self.resolve(id, Err(error)),
            },
            // 自绘标题栏：最小化 / 最大化切换 / 关闭（有托盘则收进托盘）/ 拖动窗口。
            "win" => {
                let value = match key {
                    "min" => {
                        self.main_window.set_minimized(true);
                        json!({"minimized": true})
                    }
                    "max" => {
                        let to = !self.main_window.is_maximized();
                        self.main_window.set_maximized(to);
                        json!({"maximized": to})
                    }
                    "close" => {
                        #[cfg(windows)]
                        let has_tray = self.tray.is_some();
                        #[cfg(not(windows))]
                        let has_tray = false;
                        if has_tray {
                            self.hide_main();
                            json!({"hidden": true})
                        } else {
                            let _ = self.proxy.send_event(UserEvent::Tray("quit".into()));
                            json!({"quit": true})
                        }
                    }
                    "drag" => {
                        let _ = self.main_window.drag_window();
                        json!({"drag": true})
                    }
                    _ => json!({}),
                };
                self.resolve(id, Ok(value));
            }
            "toggleLyrics" => match self.desktop_lyrics_toggle(target) {
                Ok(on) => self.resolve(id, Ok(json!({"on": on}))),
                Err(e) => self.resolve(id, Err(e)),
            },
            "tags" => {
                let value = self
                    .file_keys
                    .get(key)
                    .filter(|path| path.is_file() && media::audio_mime(path).is_some())
                    .and_then(|path| media::tags(path).ok())
                    .unwrap_or_else(|| json!({}));
                self.resolve(id, Ok(value));
            }
            "pickFiles" => {
                let paths = pick_files();
                if !paths.is_empty() {
                    self.open_paths(paths);
                }
                self.resolve(id, Ok(json!(true)));
            }
            // 选择音乐文件夹（只返回路径，具体扫描与建索引由前端调用 /api/localref/import）。
            "pickFolder" => {
                let path = pick_folder()
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default();
                self.resolve(id, Ok(json!(path)));
            }
            "open" => {
                if let Some(site) = self.sites.get(key).cloned() {
                    let url = s(&site["url"]).to_string();
                    match self.open_account(target, key, &site, &url) {
                        Ok(()) => self.resolve(id, Ok(json!(true))),
                        Err(e) => self.resolve(id, Err(e)),
                    }
                } else {
                    self.resolve(id, Err("未知平台".into()));
                }
            }
            "openSearch" => {
                if let Some(site) = self.sites.get(key).cloned() {
                    let url = search_url(&site, keyword);
                    match self.open_account(target, key, &site, &url) {
                        Ok(()) => self.resolve(id, Ok(json!(url))),
                        Err(e) => self.resolve(id, Err(e)),
                    }
                } else {
                    self.resolve(id, Err("未知平台".into()));
                }
            }
            "clear" => {
                if let Some(account) = self.accounts.remove(key) {
                    let _ = account.page.clear_all_browsing_data();
                }
                self.resolve(id, Ok(json!(true)));
            }
            _ => self.resolve(id, Err("未知操作".into())),
        }
    }
    fn open_paths(&mut self, paths: Vec<PathBuf>) {
        // 文件夹：交给前端走「引用导入」（只建索引不复制）；音频文件：临时试听。
        let mut files = Vec::new();
        let mut dirs = Vec::new();
        for path in paths {
            if path.is_dir() {
                dirs.push(path);
            } else {
                files.push(path);
            }
        }
        for dir in dirs {
            let script = format!(
                "window.addNativeFolder && window.addNativeFolder({});",
                json!(dir.to_string_lossy())
            );
            if let Err(error) = self.main.evaluate_script(&script) {
                debug_log(&format!("evaluate addNativeFolder error: {error}"));
            }
        }
        if files.is_empty() {
            return;
        }
        let entries = register_files(files, &self.root, &self.local, &mut self.file_keys);
        debug_log(&format!("open_paths entries={}", V::Array(entries.clone())));
        if entries.is_empty() {
            return;
        }
        let script = format!(
            "window.openNativeFiles && window.openNativeFiles({});",
            V::Array(entries)
        );
        if let Err(error) = self.main.evaluate_script(&script) {
            debug_log(&format!("evaluate openNativeFiles error: {error}"));
        }
    }
    fn open_account(
        &mut self,
        target: &EventLoopWindowTarget<UserEvent>,
        key: &str,
        site: &V,
        start_url: &str,
    ) -> Result<()> {
        let home_url = s(&site["url"]).to_string();
        let can_scan = !s(&site["selector"]).is_empty();
        if let Some(account) = self.accounts.get_mut(key) {
            account.window.set_visible(true);
            let _ = account.window.set_minimized(false);
            account.window.set_focus();
            account.scan = can_scan && start_url == home_url;
            account.url = start_url.to_string();
            let _ = account.page.load_url(start_url);
            return Ok(());
        }
        let title = format!("{} · 音乐坞", s(&site["name"]));
        let window = WindowBuilder::new()
            .with_title(&title)
            .with_inner_size(LogicalSize::new(1100.0, 770.0))
            .with_min_inner_size(LogicalSize::new(740.0, 520.0))
            .build(target)?;
        let base = db::expand(&std::env::var("MUSICDOCK_HOME").unwrap_or("~/.musicdock".into()));
        let data_dir = base.join("webview").join(key);
        let _ = fs::create_dir_all(&data_dir);
        if !self.contexts.contains_key(key) {
            let leaked: &'static mut wry::WebContext =
                Box::leak(Box::new(wry::WebContext::new(Some(data_dir))));
            self.contexts.insert(key.to_string(), leaked);
        }
        let toolbar_proxy = self.proxy.clone();
        let toolbar_key = key.to_string();
        let toolbar_builder = WebViewBuilder::new()
            .with_html(TOOLBAR_HTML)
            .with_ipc_handler(move |req: wry::http::Request<String>| {
                if let Ok(v) = serde_json::from_str::<V>(req.body())
                    && s(&v["action"]) == "toolbar"
                {
                    let _ = toolbar_proxy.send_event(UserEvent::Toolbar {
                        key: toolbar_key.clone(),
                        action: s(&v["button"]).to_string(),
                    });
                }
            });
        let nav_proxy = self.proxy.clone();
        let nav_key = key.to_string();
        let nav_site = site.clone();
        let load_proxy = self.proxy.clone();
        let load_key = key.to_string();
        let site_origin = site.clone();
        let page_url = start_url.to_string();
        #[cfg(target_os = "linux")]
        let fixed = {
            use gtk::prelude::*;
            use tao::platform::unix::WindowExtUnix;
            let vbox = window.default_vbox().ok_or("窗口初始化失败")?;
            let fixed = gtk::Fixed::new();
            fixed.show_all();
            vbox.pack_start(&fixed, true, true, 0);
            fixed
        };
        let (toolbar, page) = {
            let ctx: &mut wry::WebContext = &mut **self.contexts.get_mut(key).unwrap();
            let page_builder = WebViewBuilder::new_with_web_context(ctx)
                .with_url(&page_url)
                .with_navigation_handler(move |url| {
                    let allow = nav_allowed(&nav_site, &url);
                    if allow {
                        let _ = nav_proxy.send_event(UserEvent::AccountNav {
                            key: nav_key.clone(),
                            url,
                        });
                    }
                    allow
                })
                .with_new_window_req_handler({
                    let site = site_origin.clone();
                    move |url, _| {
                        if nav_allowed(&site, &url) {
                            NewWindowResponse::Allow
                        } else {
                            NewWindowResponse::Deny
                        }
                    }
                })
                .with_on_page_load_handler(move |event, url| {
                    let _ = load_proxy.send_event(UserEvent::AccountLoad {
                        key: load_key.clone(),
                        url,
                        finished: matches!(event, PageLoadEvent::Finished),
                    });
                })
                .with_permission_handler(|_| wry::PermissionResponse::Deny);
            #[cfg(target_os = "windows")]
            let (toolbar, page) = {
                let toolbar = toolbar_builder
                    .with_bounds(rect(0.0, 0.0, 1100.0, 56.0))
                    .build_as_child(&window)
                    .map_err(|e| e.to_string())?;
                let page = page_builder
                    .with_bounds(rect(0.0, 56.0, 1100.0, 714.0))
                    .build_as_child(&window)
                    .map_err(|e| e.to_string())?;
                (toolbar, page)
            };
            #[cfg(target_os = "linux")]
            let (toolbar, page) = {
                use wry::WebViewBuilderExtUnix;
                let toolbar = toolbar_builder
                    .with_bounds(rect(0.0, 0.0, 1100.0, 56.0))
                    .build_gtk(&fixed)
                    .map_err(|e| e.to_string())?;
                let page = page_builder
                    .with_bounds(rect(0.0, 56.0, 1100.0, 714.0))
                    .build_gtk(&fixed)
                    .map_err(|e| e.to_string())?;
                (toolbar, page)
            };
            (toolbar, page)
        };
        let _ = &window;
        #[cfg(target_os = "linux")]
        let _ = &fixed;
        self.accounts.insert(
            key.to_string(),
            Account {
                window,
                toolbar,
                page,
                scan: can_scan && start_url == home_url,
                url: page_url,
            },
        );
        self.update_toolbar(key);
        Ok(())
    }
    fn show_main(&self) {
        self.main_window.set_visible(true);
        let _ = self.main_window.set_minimized(false);
        self.main_window.set_focus();
        #[cfg(windows)]
        {
            if !self.main_window.is_visible() {
                // tao 的可见性缓存认为已可见但真实窗口仍隐藏时的兜底。
                show_window_raw(&self.main_window, 5);
            }
            set_foreground(&self.main_window);
        }
    }
    /// 收进系统托盘（点自绘关闭按钮或系统 CloseRequested 时）。
    fn hide_main(&mut self) {
        self.main_window.set_visible(false);
        #[cfg(windows)]
        if self.main_window.is_visible() {
            // tao 的可见性缓存与真实窗口失步时的兜底：直接改 Win32 状态。
            show_window_raw(&self.main_window, 0);
        }
        debug_log(&format!(
            "main hidden visible={}",
            self.main_window.is_visible()
        ));
    }
    /// 把窗口最大化状态同步给自绘标题栏的「最大化 / 还原」按钮。
    fn push_win_state(&mut self) {
        let max = self.main_window.is_maximized();
        if max != self.max_reported {
            self.max_reported = max;
            let script = format!(
                "window.dispatchEvent(new CustomEvent('mdWinState', {{detail: {{maximized: {max}}}}}));"
            );
            let _ = self.main.evaluate_script(&script);
        }
    }
    /// 主窗口全屏开关：原生无边框全屏（盖住任务栏），退出时由 tao 还原全屏前的位置与大小。
    fn set_fullscreen(&mut self, on: bool) -> Result<bool> {
        let was_on = self.main_window.fullscreen().is_some();
        debug_log(&format!("set_fullscreen on={on} was={was_on}"));
        if on && !was_on {
            // 若窗口在托盘里先唤回，避免全屏后丢到不可见区域。
            if !self.main_window.is_visible() {
                self.show_main();
            }
            self.main_window
                .set_fullscreen(Some(Fullscreen::Borderless(None)));
        } else if !on && was_on {
            self.main_window.set_fullscreen(None);
        }
        let now = self.main_window.fullscreen().is_some();
        self.fs_reported = now;
        // 立刻回传一次状态，避免 Resized 事件延迟时前端等不到结果。
        let script = format!(
            "window.dispatchEvent(new CustomEvent('mdFullscreen', {{detail: {{on: {now}}}}}));"
        );
        let _ = self.main.evaluate_script(&script);
        Ok(now)
    }
    fn shutdown(&mut self) {
        self.desktop_lyrics = None;
        #[cfg(windows)]
        {
            // 主动移除托盘图标，避免任务栏通知区域留下“幽灵图标”。
            self.tray.take();
        }
    }
    fn push_lyrics(&self, text: &str, next: &str, playing: bool) {
        if let Some(lyrics) = &self.desktop_lyrics {
            let script = format!(
                "window.setLyric && window.setLyric({}, {}, {});",
                json!(text),
                json!(next),
                playing
            );
            let _ = lyrics.page.evaluate_script(&script);
        }
    }
    fn notify_lyrics_state(&self, on: bool) {
        let script = format!(
            "window.dispatchEvent(new CustomEvent('mdDesktopLyrics', {{detail: {{on: {}}}}}));",
            on
        );
        let _ = self.main.evaluate_script(&script);
    }
    fn push_current_lyrics(&self) {
        let _ = self
            .main
            .evaluate_script("window.musicDockLyricsPush && window.musicDockLyricsPush();");
    }
    /// 开关控制面板：把歌词窗向上加高（或还原），歌词条本身停在屏幕原位；同时同步页面状态。
    fn set_lyrics_panel(&mut self, open: bool) -> bool {
        let Some(lyrics) = self.desktop_lyrics.as_mut() else {
            return false;
        };
        let changed = lyrics.panel_open != open;
        lyrics.panel_open = open;
        let scale = lyrics.window.scale_factor().max(0.1);
        let want_h = LYRICS_H + if open { LYRICS_PANEL_H } else { 0.0 };
        let current_h = lyrics.window.inner_size().height as f64 / scale;
        if changed || (current_h - want_h).abs() > 1.0 {
            let pos = lyrics.window.outer_position().ok();
            let delta_phys = ((want_h - current_h) * scale).round() as i32;
            lyrics
                .window
                .set_inner_size(LogicalSize::new(LYRICS_W, want_h));
            if let Some(pos) = pos
                && delta_phys != 0
            {
                // 打开：窗口变高，顶边上移相同距离，底部的歌词条保持原地；关闭反之。
                let mut y = pos.y - delta_phys;
                if let Some(monitor) = lyrics.window.current_monitor() {
                    y = y.max(monitor.position().y);
                }
                lyrics
                    .window
                    .set_outer_position(tao::dpi::PhysicalPosition::new(pos.x, y));
            }
            #[cfg(windows)]
            style_lyrics_window(&lyrics.window, lyrics.opacity);
        }
        let _ = lyrics.page.evaluate_script(&format!(
            "window.setLyricPanel && window.setLyricPanel({open});"
        ));
        true
    }
    fn desktop_lyrics_toggle(&mut self, target: &EventLoopWindowTarget<UserEvent>) -> Result<bool> {
        let visible = self
            .desktop_lyrics
            .as_ref()
            .map(|lyrics| lyrics.window.is_visible());
        if visible == Some(true) {
            // 隐藏时先收起面板、还原窗口高度，下次再打开仍是干净的歌词条。
            self.set_lyrics_panel(false);
            if let Some(lyrics) = &self.desktop_lyrics {
                lyrics.window.set_visible(false);
            }
            self.notify_lyrics_state(false);
            return Ok(false);
        }
        if visible == Some(false) {
            if let Some(lyrics) = &self.desktop_lyrics {
                lyrics.window.set_visible(true);
                #[cfg(windows)]
                style_lyrics_window(&lyrics.window, lyrics.opacity);
            }
            self.notify_lyrics_state(true);
            self.push_current_lyrics();
            return Ok(true);
        }
        #[cfg(windows)]
        {
            let lyrics = self.create_desktop_lyrics(target)?;
            self.desktop_lyrics = Some(lyrics);
            self.notify_lyrics_state(true);
            self.push_current_lyrics();
            Ok(true)
        }
        #[cfg(not(windows))]
        {
            let _ = target;
            Err("桌面歌词窗口目前仅支持 Windows".into())
        }
    }
    #[cfg(windows)]
    fn create_desktop_lyrics(
        &mut self,
        target: &EventLoopWindowTarget<UserEvent>,
    ) -> Result<DesktopLyrics> {
        use tao::platform::windows::WindowExtWindows;
        // 歌词窗是一块不透明的深色玻璃圆角卡片：WebView2 在这台 Win10 上做不了逐像素透明，
        // 所以不依赖透明窗口，改用系统圆角区域裁出 28px 圆角；「不透明度」用分层窗口整体 alpha。
        let (width, height) = (LYRICS_W, LYRICS_H);
        let window = WindowBuilder::new()
            .with_title("音乐坞 · 桌面歌词")
            .with_inner_size(LogicalSize::new(width, height))
            .with_resizable(false)
            .with_decorations(false)
            .with_always_on_top(true)
            .with_visible(false)
            .build(target)?;
        let _ = window.set_skip_taskbar(true);
        apply_rounded_region(&window, LYRICS_RADIUS);
        apply_layered_alpha(&window, 100);
        // 默认放在主屏底部居中；用户可以按住歌词条拖动。
        if let Some(monitor) = window.primary_monitor().or_else(|| window.current_monitor()) {
            let scale = monitor.scale_factor();
            let size = monitor.size();
            let screen_w = size.width as f64 / scale;
            let screen_h = size.height as f64 / scale;
            let x = ((screen_w - width) / 2.0).max(0.0);
            let y = (screen_h - height - 92.0).max(0.0);
            window.set_outer_position(tao::dpi::LogicalPosition::new(x, y));
        }
        let base = db::expand(&std::env::var("MUSICDOCK_HOME").unwrap_or("~/.musicdock".into()));
        let dir = base.join("webview").join("lyrics");
        let _ = fs::create_dir_all(&dir);
        let ctx: &'static mut wry::WebContext =
            Box::leak(Box::new(wry::WebContext::new(Some(dir))));
        let drag_proxy = self.proxy.clone();
        let page = WebViewBuilder::new_with_web_context(ctx)
            .with_html(LYRICS_HTML)
            // 不透明深色底：首帧到达前先铺同色，任何情况下都不会露出白底。
            .with_background_color((10, 16, 29, 255))
            .with_ipc_handler(move |req: wry::http::Request<String>| {
                if let Ok(v) = serde_json::from_str::<V>(req.body()) {
                    match s(&v["action"]) {
                        "lyricdrag" => {
                            let _ = drag_proxy.send_event(UserEvent::LyricsDrag {
                                x: v["x"].as_i64().unwrap_or(0) as i32,
                                y: v["y"].as_i64().unwrap_or(0) as i32,
                                end: v["end"].as_bool().unwrap_or(false),
                            });
                        }
                        "lyricready" => {
                            let _ = drag_proxy.send_event(UserEvent::LyricsReady);
                        }
                        "lyricpanel" => {
                            let _ = drag_proxy.send_event(UserEvent::LyricsPanel {
                                open: v["open"].as_bool().unwrap_or(false),
                            });
                        }
                        "lyricshowmain" => {
                            let _ = drag_proxy.send_event(UserEvent::LyricsShowMain);
                        }
                        "lyrichide" => {
                            let _ = drag_proxy.send_event(UserEvent::LyricsHide);
                        }
                        "lyricopacity" => {
                            let percent = v["value"].as_u64().unwrap_or(100).clamp(25, 100) as u8;
                            let _ = drag_proxy.send_event(UserEvent::LyricsOpacity { percent });
                        }
                        _ => {}
                    }
                }
            })
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_permission_handler(|_| wry::PermissionResponse::Deny)
            .build(&window)
            .map_err(|e| e.to_string())?;
        window.set_visible(true);
        // tao 显示窗口时会按自己的标记集重写扩展样式（WS_EX_LAYERED 会被清掉），
        // 所以显示后再贴一次圆角区域与分层透明，初始 100% 不透明。
        style_lyrics_window(&window, 100);
        Ok(DesktopLyrics {
            window,
            page,
            panel_open: false,
            opacity: 100,
        })
    }
    fn toolbar(&mut self, key: &str, action: &str) {
        let Some(site) = self.sites.get(key).cloned() else {
            return;
        };
        match action {
            "ready" => {}
            "back" => {
                if let Some(account) = self.accounts.get(key) {
                    let _ = account.page.go_back();
                }
            }
            "reload" => {
                if let Some(account) = self.accounts.get(key) {
                    let _ = account.page.reload();
                }
            }
            "home" => {
                if let Some(account) = self.accounts.get_mut(key) {
                    account.scan = false;
                    let _ = account.page.load_url(s(&site["url"]));
                }
            }
            "scan" => {
                if let Some(account) = self.accounts.get_mut(key) {
                    account.scan = true;
                    let _ = account.page.load_url(s(&site["url"]));
                }
            }
            "import" => {
                let url = self
                    .accounts
                    .get(key)
                    .and_then(|account| canonical_playlist_url(key, &account.url));
                if let Some(url) = url {
                    let script = format!(
                        "window.dispatchEvent(new CustomEvent('mdPlaylist', {{detail: {}}}));",
                        json!(url)
                    );
                    let _ = self.main.evaluate_script(&script);
                    self.accounts.remove(key);
                    self.main_window.set_focus();
                }
            }
            "close" => {
                self.accounts.remove(key);
                self.main_window.set_focus();
            }
            _ => {}
        }
        self.update_toolbar(key);
    }
    fn update_toolbar(&self, key: &str) {
        let (Some(account), Some(site)) = (self.accounts.get(key), self.sites.get(key)) else {
            return;
        };
        let tip = if let Some(custom) = site["tip"].as_str().filter(|text| !text.is_empty()) {
            custom.to_string()
        } else if key == "kuwo" {
            "请阅读协议，再选微信或 QQ 扫码".to_string()
        } else if key == "qq" {
            "请用手机 QQ 或微信扫码".to_string()
        } else {
            format!("请用{} App 扫码", s(&site["name"]))
        };
        let status = json!({
            "name": s(&site["name"]),
            "tip": tip,
            "host": host_of(&account.url),
            "canBack": account.page.can_go_back().unwrap_or(false),
            "canImport": canonical_playlist_url(key, &account.url).is_some(),
            "hasPlaylists": matches!(key, "netease" | "qq" | "kuwo"),
            "scan": !s(&site["selector"]).is_empty(),
            "error": ""
        });
        let script = format!("window.__dockStatus && window.__dockStatus({status});");
        let _ = account.toolbar.evaluate_script(&script);
    }
}

fn register_files(
    paths: Vec<PathBuf>,
    root: &str,
    local: &server::LocalFiles,
    file_keys: &mut HashMap<String, PathBuf>,
) -> Vec<V> {
    let mut lrcs: HashMap<String, PathBuf> = HashMap::new();
    for path in &paths {
        let is_lrc = path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.eq_ignore_ascii_case("lrc"))
            .unwrap_or(false);
        if is_lrc
            && path.is_file()
            && let Some(stem) = path.file_stem().and_then(|s| s.to_str())
        {
            lrcs.insert(stem.to_lowercase(), path.clone());
        }
    }
    let mut entries = Vec::new();
    for path in paths {
        if !path.is_file() || media::audio_mime(&path).is_none() {
            continue;
        }
        let Some(name) = path
            .file_name()
            .and_then(|n| n.to_str())
            .map(str::to_string)
        else {
            continue;
        };
        let size = path.metadata().map(|m| m.len()).unwrap_or(0);
        let normalized: String = name.nfc().collect();
        file_keys.insert(format!("{normalized}:{size}"), path.clone());
        let id = format!("{:016x}{:016x}", random(), random());
        local.lock().unwrap().insert(id.clone(), path.clone());
        let lrc_url = path
            .file_stem()
            .and_then(|s| s.to_str())
            .and_then(|stem| lrcs.get(&stem.to_lowercase()))
            .map(|lrc| {
                let lid = format!("{:016x}{:016x}", random(), random());
                local.lock().unwrap().insert(lid.clone(), lrc.clone());
                format!("{root}api/local/{lid}")
            });
        entries.push(json!({
            "name": name,
            "size": size,
            "url": format!("{root}api/local/{id}"),
            "lrcUrl": lrc_url
        }));
    }
    entries
}

#[cfg(target_os = "windows")]
fn pick_folder() -> Option<PathBuf> {
    use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance};
    use windows::Win32::UI::Shell::{
        FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, FileOpenDialog, IFileOpenDialog,
        SIGDN_FILESYSPATH,
    };
    use windows::core::HSTRING;
    let pick = || -> windows::core::Result<PathBuf> {
        let dialog: IFileOpenDialog =
            unsafe { CoCreateInstance(&FileOpenDialog, None, CLSCTX_ALL)? };
        unsafe {
            let options = dialog.GetOptions()?;
            dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST)?;
            let title = HSTRING::from("选择音乐文件夹");
            dialog.SetTitle(&title)?;
            dialog.Show(None)?;
            let item = dialog.GetResult()?;
            let name = item.GetDisplayName(SIGDN_FILESYSPATH)?;
            let text = name.to_string()?;
            windows::Win32::System::Com::CoTaskMemFree(Some(name.0 as *const std::ffi::c_void));
            Ok(PathBuf::from(text))
        }
    };
    let result = pick();
    match &result {
        Ok(path) => debug_log(&format!("pickFolder ok: {path:?}")),
        Err(error) => debug_log(&format!("pickFolder cancelled/error: {error}")),
    }
    result.ok()
}

#[cfg(target_os = "linux")]
fn pick_folder() -> Option<PathBuf> {
    use gtk::prelude::*;
    let dialog = gtk::FileChooserDialog::with_buttons(
        Some("选择音乐文件夹"),
        None::<&gtk::Window>,
        gtk::FileChooserAction::SelectFolder,
        &[
            ("取消", gtk::ResponseType::Cancel),
            ("选择", gtk::ResponseType::Accept),
        ],
    );
    let picked = if dialog.run() == gtk::ResponseType::Accept {
        dialog.filename()
    } else {
        None
    };
    dialog.close();
    picked
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn pick_folder() -> Option<PathBuf> {
    None
}

#[cfg(target_os = "windows")]
fn pick_files() -> Vec<PathBuf> {
    use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance};
    use windows::Win32::UI::Shell::{
        FOS_ALLOWMULTISELECT, FOS_FILEMUSTEXIST, FileOpenDialog, IFileOpenDialog, SIGDN_FILESYSPATH,
    };
    use windows::core::HSTRING;
    let pick = || -> windows::core::Result<Vec<PathBuf>> {
        let dialog: IFileOpenDialog =
            unsafe { CoCreateInstance(&FileOpenDialog, None, CLSCTX_ALL)? };
        unsafe {
            let options = dialog.GetOptions()?;
            dialog.SetOptions(options | FOS_ALLOWMULTISELECT | FOS_FILEMUSTEXIST)?;
            let title = HSTRING::from("选择音频文件");
            dialog.SetTitle(&title)?;
            dialog.Show(None)?;
            let items = dialog.GetResults()?;
            let count = items.GetCount()?;
            let mut out = Vec::new();
            for index in 0..count {
                let item = items.GetItemAt(index)?;
                let name = item.GetDisplayName(SIGDN_FILESYSPATH)?;
                let text = name.to_string()?;
                windows::Win32::System::Com::CoTaskMemFree(Some(name.0 as *const std::ffi::c_void));
                out.push(PathBuf::from(text));
            }
            Ok(out)
        }
    };
    let result = pick();
    match &result {
        Ok(paths) => debug_log(&format!("pick ok: {paths:?}")),
        Err(error) => debug_log(&format!("pick error: {error}")),
    }
    result.unwrap_or_default()
}

#[cfg(target_os = "linux")]
fn pick_files() -> Vec<PathBuf> {
    use gtk::prelude::*;
    let dialog = gtk::FileChooserDialog::with_buttons(
        Some("选择音频文件"),
        None::<&gtk::Window>,
        gtk::FileChooserAction::Open,
        &[
            ("取消", gtk::ResponseType::Cancel),
            ("打开", gtk::ResponseType::Accept),
        ],
    );
    dialog.set_select_multiple(true);
    let filter = gtk::FileFilter::new();
    filter.set_name(Some("音频文件"));
    for pattern in [
        "*.mp3", "*.flac", "*.m4a", "*.wav", "*.ogg", "*.opus", "*.aac", "*.lrc",
    ] {
        filter.add_pattern(pattern);
    }
    dialog.add_filter(filter);
    let files = if dialog.run() == gtk::ResponseType::Accept {
        dialog.filenames()
    } else {
        Vec::new()
    };
    dialog.close();
    files
}

fn host_of(url: &str) -> String {
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or("");
    rest.split(['/', '?', '#'])
        .next()
        .unwrap_or("")
        .rsplit('@')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn nav_allowed(site: &V, url: &str) -> bool {
    if url == "about:blank" {
        return true;
    }
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.contains('@') || authority.contains(':') {
        return false;
    }
    let host = authority.to_ascii_lowercase();
    // HiFiTi 这类论坛/资源站：搜索后的帖子、网盘跳转都在任意 HTTPS 站点间流转。
    if site["openExternal"].as_bool() == Some(true) {
        return true;
    }
    let mut hosts: Vec<String> = site["hosts"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(|s| s.to_ascii_lowercase()))
        .collect();
    for extra in [
        "open.weixin.qq.com",
        "graph.qq.com",
        "ptlogin2.qq.com",
        "oauth.weibo.com",
    ] {
        hosts.push(extra.to_string());
    }
    hosts
        .iter()
        .any(|domain| host == *domain || host.ends_with(&format!(".{domain}")))
}

fn search_url(site: &V, keyword: &str) -> String {
    let base = s(&site["url"]).to_string();
    let query = keyword.trim();
    let template = s(&site["search"]);
    if query.is_empty() || template.is_empty() {
        return base;
    }
    template.replace("{q}", &percent_encode(query))
}

fn percent_encode(text: &str) -> String {
    let mut out = String::new();
    for byte in text.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            b' ' => out.push_str("%20"),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// 绕过 tao 的可见性缓存直接调用 Win32 ShowWindow（command：0=SW_HIDE，5=SW_SHOW）。
#[cfg(windows)]
fn show_window_raw(window: &Window, command: i32) {
    #[link(name = "user32")]
    unsafe extern "system" {
        fn ShowWindow(hwnd: *mut std::ffi::c_void, command: i32) -> i32;
    }
    use tao::platform::windows::WindowExtWindows;
    unsafe {
        ShowWindow(window.hwnd() as *mut std::ffi::c_void, command);
    }
}

#[cfg(windows)]
fn set_foreground(window: &Window) {
    #[link(name = "user32")]
    unsafe extern "system" {
        fn SetForegroundWindow(hwnd: *mut std::ffi::c_void) -> i32;
    }
    use tao::platform::windows::WindowExtWindows;
    unsafe {
        SetForegroundWindow(window.hwnd() as *mut std::ffi::c_void);
    }
}

/// 在独立线程里注册媒体键，收到 WM_HOTKEY 后转发给事件循环。
#[cfg(windows)]
fn spawn_media_hotkeys(proxy: EventLoopProxy<UserEvent>) {
    std::thread::spawn(move || {
        #[repr(C)]
        struct Msg {
            hwnd: *mut std::ffi::c_void,
            message: u32,
            wparam: usize,
            lparam: isize,
            time: u32,
            pt: [i32; 2],
        }
        #[link(name = "user32")]
        unsafe extern "system" {
            fn RegisterHotKey(
                hwnd: *mut std::ffi::c_void,
                id: i32,
                modifiers: u32,
                vk: u32,
            ) -> i32;
            fn UnregisterHotKey(hwnd: *mut std::ffi::c_void, id: i32) -> i32;
            fn GetMessageW(msg: *mut Msg, hwnd: *mut std::ffi::c_void, min: u32, max: u32)
            -> i32;
        }
        const MOD_NOREPEAT: u32 = 0x4000;
        const WM_HOTKEY: u32 = 0x0312;
        let keys: [(i32, u32, &str); 4] = [
            (1, 0xB3, "toggle"), // VK_MEDIA_PLAY_PAUSE
            (2, 0xB0, "next"),   // VK_MEDIA_NEXT_TRACK
            (3, 0xB1, "prev"),   // VK_MEDIA_PREV_TRACK
            (4, 0xB2, "stop"),   // VK_MEDIA_STOP
        ];
        let mut registered = 0;
        for (id, vk, _) in keys {
            let ok = unsafe { RegisterHotKey(std::ptr::null_mut(), id, MOD_NOREPEAT, vk) };
            if ok != 0 {
                registered += 1;
            }
        }
        debug_log(&format!("media hotkeys registered: {registered}"));
        if registered == 0 {
            return;
        }
        let mut msg: Msg = unsafe { std::mem::zeroed() };
        loop {
            let r = unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) };
            if r <= 0 {
                break;
            }
            if msg.message == WM_HOTKEY {
                let id = msg.wparam as i32;
                if let Some((_, _, command)) = keys.iter().find(|(key_id, _, _)| *key_id == id) {
                    let _ = proxy.send_event(UserEvent::Tray((*command).to_string()));
                }
            }
        }
        for (id, _, _) in keys {
            unsafe {
                UnregisterHotKey(std::ptr::null_mut(), id);
            }
        }
    });
}

#[cfg(windows)]
fn build_tray(proxy: &EventLoopProxy<UserEvent>) -> Option<tray_icon::TrayIcon> {
    use tray_icon::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
    use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    const ICON_RGBA: &[u8] = include_bytes!("../tray_icon.rgba");
    let icon = Icon::from_rgba(ICON_RGBA.to_vec(), 32, 32).ok()?;
    let menu = Menu::new();
    let show = MenuItem::with_id("show", "显示音乐坞", true, None);
    let toggle = MenuItem::with_id("toggle", "播放 / 暂停", true, None);
    let next = MenuItem::with_id("next", "下一首", true, None);
    let prev = MenuItem::with_id("prev", "上一首", true, None);
    let lyrics = MenuItem::with_id("lyrics", "桌面歌词", true, None);
    let separator = PredefinedMenuItem::separator();
    let quit = MenuItem::with_id("quit", "退出音乐坞", true, None);
    menu.append_items(&[
        &show,
        &toggle,
        &next,
        &prev,
        &lyrics,
        &separator,
        &quit,
    ])
    .ok()?;
    let menu_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |event: MenuEvent| {
        let command = event.id.0.clone();
        let _ = menu_proxy.send_event(UserEvent::Tray(command));
    })));
    let click_proxy = proxy.clone();
    TrayIconEvent::set_event_handler(Some(move |event: TrayIconEvent| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        } = event
        {
            let _ = click_proxy.send_event(UserEvent::Tray("show".into()));
        }
    }));
    TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_tooltip("音乐坞")
        .with_icon(icon)
        .build()
        .ok()
}

fn canonical_playlist_url(key: &str, url: &str) -> Option<String> {
    let (source, id) = sources::detect(url)?;
    if source != key {
        return None;
    }
    let prefix = match source {
        "qq" => "https://y.qq.com/n/ryqq/playlist/",
        "kuwo" => "https://www.kuwo.cn/playlist_detail/",
        _ => "https://music.163.com/playlist?id=",
    };
    Some(format!("{prefix}{id}"))
}

fn scan_script(site: &V) -> String {
    let selector = json!(s(&site["selector"]));
    let home = json!(s(&site["url"]));
    format!(
        r#"(async()=>{{for(let i=0;i<26;i++){{await new Promise(r=>setTimeout(r,i?230:550));if(location.origin!==new URL({home}).origin)return;const a=[...document.querySelectorAll({selector})].find(el=>el.getBoundingClientRect().width && /^登\s*[录陆]$/.test(el.innerText.trim()));if(a){{a.click();return;}}}}}})();"#
    )
}

const TOOLBAR_HTML: &str = r#"<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>音乐坞</title>
<style>
html,body{margin:0;height:100%;background:#121723;color:#e8edf5;font:13px system-ui,"Microsoft YaHei",sans-serif;overflow:hidden}
header{height:56px;box-sizing:border-box;display:flex;align-items:center;gap:10px;padding:0 12px;border-bottom:1px solid #ffffff14}
.status{flex:1;min-width:0;display:flex;gap:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.status strong{font-size:14px}.status span{color:#96a3b8;overflow:hidden;text-overflow:ellipsis}
.actions{display:flex;gap:6px;flex-shrink:0}
button{height:32px;padding:0 10px;border-radius:8px;border:1px solid #ffffff1f;background:#ffffff0d;color:#e8edf5;cursor:pointer;font-size:12px}
button:hover:not(:disabled){background:#ffffff19}button:disabled{opacity:.4;cursor:default}
</style></head><body>
<header><div class="status"><strong id="site"></strong><span id="tip"></span></div>
<div class="actions">
<button data-action="back">后退</button><button data-action="reload">刷新</button>
<button data-action="home">首页</button><button data-action="scan">重新扫码</button>
<button data-action="import" id="import">导入当前歌单</button><button data-action="close">回到音乐坞</button>
</div></header>
<script>
for (const b of document.querySelectorAll("button[data-action]")) b.onclick = () => window.ipc.postMessage(JSON.stringify({action:"toolbar", button:b.dataset.action}));
window.__dockStatus = data => {
  document.getElementById("site").textContent = data.name || "";
  document.getElementById("tip").textContent = data.error || [data.host, data.tip].filter(Boolean).join("  ·  ");
  document.querySelector('[data-action="back"]').disabled = !data.canBack;
  document.querySelector('[data-action="scan"]').hidden = data.scan === false;
  const imp = document.getElementById("import");
  imp.hidden = !data.hasPlaylists; imp.disabled = !data.canImport;
};
window.addEventListener("DOMContentLoaded", () => window.ipc.postMessage(JSON.stringify({action:"toolbar", button:"ready"})));
</script></body></html>"#;

/// 桌面歌词窗尺寸（逻辑像素）：收起时只有歌词条本身；展开控制面板时窗口向上加高
/// `LYRICS_PANEL_H`，面板与歌词处在同一块玻璃卡片上，歌词条本身位置保持不动。
const LYRICS_W: f64 = 760.0;
const LYRICS_H: f64 = 108.0;
const LYRICS_PANEL_H: f64 = 52.0;
/// 圆角半径：Win10 的窗口区域裁切（`SetWindowRgn`）是逐像素的硬边界，没有抗锯齿，
/// 半径越大弧线上的 1px 台阶越长越显眼（28px 时约有 16 级台阶，像毛刺）。
/// 降到 16px 后弧线缩短一半，台阶最长只有 2–3px，正常观看距离下基本看不出锯齿。
const LYRICS_RADIUS: f64 = 16.0;

/// 用系统窗口区域裁出圆角。不依赖 WebView2 逐像素透明（Win10 上透明窗口会露白底），
/// 页面内部铺满不透明深色玻璃，圆角之外由系统区域直接裁掉。
/// 把窗口裁成圆角（系统窗口区域）：四角只保留卡片自己的圆角曲线，不露出页面底色。
///
/// 关键点：`SetWindowRgn` 的区域坐标是按**整个窗口外框左上角**算的，而无边框窗口
/// （tao 默认保留 DWM 阴影）还有一圈不可见的非客户区：左右各 8px、底部 8px（100% 缩放时）。
/// 之前直接用 `0..inner_size` 建区域，结果区域整体左移了 8px：左边把非客户区圈了进来
/// （露出一条 8px 宽的白边，裁剪成月牙形），右边又把卡片最右 8px 裁掉了。这里改成先取
/// 客户区在窗口坐标里的真实位置，再贴着客户区裁圆角。
#[cfg(windows)]
fn apply_rounded_region(window: &Window, logical_radius: f64) {
    use tao::platform::windows::WindowExtWindows;
    use windows::Win32::Foundation::{HWND, POINT, RECT};
    use windows::Win32::Graphics::Gdi::{ClientToScreen, CreateRoundRectRgn, DeleteObject, SetWindowRgn};
    use windows::Win32::UI::WindowsAndMessaging::{GetClientRect, GetWindowRect};
    let hwnd = HWND(window.hwnd() as *mut std::ffi::c_void);
    let (mut wr, mut cr) = (RECT::default(), RECT::default());
    let mut origin = POINT { x: 0, y: 0 };
    unsafe {
        let _ = GetWindowRect(hwnd, &mut wr);
        let _ = GetClientRect(hwnd, &mut cr);
        let _ = ClientToScreen(hwnd, &mut origin);
    }
    let (cw, ch) = (cr.right - cr.left, cr.bottom - cr.top);
    if cw <= 0 || ch <= 0 {
        return;
    }
    let (ox, oy) = (origin.x - wr.left, origin.y - wr.top);
    let css_r = (cw as f64) * (logical_radius / LYRICS_W);
    let mut r = (css_r.round() as i32).max(1);
    let limit = r + 16;
    loop {
        let rgn = unsafe { CreateRoundRectRgn(ox, oy, ox + cw + 1, oy + ch + 1, r * 2, r * 2) };
        if rgn.is_invalid() {
            return;
        }
        if r >= limit || region_fits_card_corner(rgn, ox, oy, css_r) {
            unsafe {
                // 设置成功后区域归系统所有，由系统负责释放。
                let _ = SetWindowRgn(hwnd, Some(rgn), true);
            }
            return;
        }
        unsafe {
            let _ = DeleteObject(rgn.into());
        }
        r += 1;
    }
}

/// 左上角卡片的圆角曲线外侧（沿法线外移 0.75px）取几个采样点：若都已在区域之外，
/// 说明系统裁出的圆角不比卡片更“方”，四角不会露出页面底色。`(ox, oy)` 是客户区
/// 左上角在窗口坐标里的位置（系统区域用窗口坐标）。
#[cfg(windows)]
fn region_fits_card_corner(
    rgn: windows::Win32::Graphics::Gdi::HRGN,
    ox: i32,
    oy: i32,
    css_r: f64,
) -> bool {
    use windows::Win32::Graphics::Gdi::PtInRegion;
    let d = css_r + 0.75;
    for deg in [18.0_f64, 34.0, 45.0, 56.0, 72.0] {
        let a = deg.to_radians();
        let x = ox + (css_r - d * a.cos()).round().max(0.0) as i32;
        let y = oy + (css_r - d * a.sin()).round().max(0.0) as i32;
        if unsafe { PtInRegion(rgn, x, y) }.as_bool() {
            return false;
        }
    }
    true
}

/// 给歌词窗同时贴好圆角区域与整窗分层透明（tao 改写扩展样式/改尺寸后都要重新调用）。
#[cfg(windows)]
fn style_lyrics_window(window: &Window, opacity: u8) {
    apply_rounded_region(window, LYRICS_RADIUS);
    apply_layered_alpha(window, opacity);
}

/// 整窗分层透明：把「不透明度」映射为整个歌词窗的 alpha（30–99%）。
///
/// 100% 时**不用**分层窗口：tao 在显示窗口时会按它的标记重写扩展样式（会把 WS_EX_LAYERED
/// 清掉），我们就顺势保持 tao 的原样——这是已知能正常渲染 WebView2 的状态；
/// 只有用户把滑块拉低到 100% 以下才加上 WS_EX_LAYERED 做整窗 alpha，拉回 100% 再去掉。
#[cfg(windows)]
fn apply_layered_alpha(window: &Window, percent: u8) {
    use tao::platform::windows::WindowExtWindows;
    use windows::Win32::Foundation::{COLORREF, HWND};
    use windows::Win32::UI::WindowsAndMessaging::{
        GWL_EXSTYLE, GetWindowLongPtrW, LWA_ALPHA, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE,
        SWP_NOSIZE, SWP_NOZORDER, SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos,
        WS_EX_LAYERED,
    };
    let hwnd = HWND(window.hwnd() as *mut std::ffi::c_void);
    let percent = percent.clamp(25, 100);
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let layered = (ex as u32 & WS_EX_LAYERED.0) != 0;
        if percent >= 100 {
            if layered {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex & !(WS_EX_LAYERED.0 as isize));
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                );
            }
            return;
        }
        let alpha = (percent as u32 * 255 + 50) / 100;
        if !layered {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex | WS_EX_LAYERED.0 as isize);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
        let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), alpha as u8, LWA_ALPHA);
    }
}

const LYRICS_HTML: &str = r##"<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="color-scheme" content="dark"><title>音乐坞 · 桌面歌词</title>
<style>
:root{--lyric-font:"FZQingKeBenYueSongS-R-GB","FZQingKeBenYueSong","方正清刻本悦宋简体","霞鶩文楷","LXGW WenKai","Songti SC","STSong","SimSun",serif}
*{box-sizing:border-box}
html,body{margin:0;height:100%;overflow:hidden;background:#0b1424}
body{font-family:"Microsoft YaHei UI","Microsoft YaHei","PingFang SC","Noto Sans SC",system-ui,sans-serif;color:#eef4ff;user-select:none;-webkit-user-select:none}

/* ---------- 整块深色玻璃卡片（开合面板都是同一块，圆角交给系统区域裁切） ---------- */
#slab{position:absolute;inset:0;border-radius:16px;overflow:hidden;isolation:isolate;background:#0c1526}
.bg{position:absolute;inset:0;pointer-events:none;
  background:
    radial-gradient(120% 190% at 2% -10%, rgba(122,168,255,.52) 0%, rgba(96,140,230,.22) 30%, rgba(88,128,210,0) 58%),
    radial-gradient(90% 175% at 102% 112%, rgba(255,170,106,.38) 0%, rgba(255,160,96,.11) 38%, rgba(255,160,96,0) 64%),
    linear-gradient(112deg, #1b2b4a 0%, #14213b 34%, #0f1a2f 62%, #0a1322 100%);
}
.bg::after{content:"";position:absolute;inset:0;border-radius:inherit;
  box-shadow: inset 0 1px 0 rgba(255,255,255,.30), inset 0 -1px 0 rgba(0,0,0,.55),
              inset 0 0 0 1px rgba(214,232,255,.16), inset 0 0 48px rgba(6,12,26,.32);
}
/* 玻璃后缓慢游走的两束柔光：冷蓝（左）与暖橙（右），和播放页同一个语言 */
.aurora{position:absolute;border-radius:50%;filter:blur(34px);will-change:transform}
.a1{left:-9%;top:-170%;width:46%;height:400%;background:radial-gradient(closest-side, rgba(130,176,255,.62), rgba(130,176,255,0));animation:driftA 18s ease-in-out infinite alternate}
.a2{right:-6%;bottom:-190%;width:44%;height:380%;background:radial-gradient(closest-side, rgba(255,172,112,.48), rgba(255,172,112,0));animation:driftB 22s ease-in-out infinite alternate}
@keyframes driftA{from{transform:translate3d(-4%,0,0) scale(1)}to{transform:translate3d(24%,5%,0) scale(1.12)}}
@keyframes driftB{from{transform:translate3d(3%,0,0) scale(1.04)}to{transform:translate3d(-20%,-5%,0) scale(.93)}}
/* 斜向反光 + 上半部冷光 + 细颗粒 */
.sheen{position:absolute;inset:0;
  background:linear-gradient(116deg, rgba(240,247,255,.17) 0%, rgba(240,247,255,.045) 18%, rgba(255,255,255,0) 34%, rgba(255,255,255,0) 70%, rgba(255,232,208,.08) 85%, rgba(255,232,208,0) 100%);
}
.sheen::after{content:"";position:absolute;left:0;right:0;top:0;height:50%;background:linear-gradient(180deg, rgba(255,255,255,.10), rgba(255,255,255,0))}
.grain{position:absolute;inset:0;opacity:.06;mix-blend-mode:overlay;
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='150' height='150'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.9' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E")}
/* 底边游走的一线流光 */
.edge{position:absolute;left:32px;right:32px;bottom:0;height:2px;overflow:hidden;border-radius:2px}
.edge::before{content:"";position:absolute;inset:0;opacity:.5;background:linear-gradient(90deg,rgba(150,196,255,0),rgba(150,196,255,.42) 20%,rgba(255,246,232,.46) 80%,rgba(255,180,120,0))}
.edge::after{content:"";position:absolute;top:0;bottom:0;left:0;width:30%;border-radius:2px;
  background:linear-gradient(90deg,rgba(160,200,255,0),#d3e4ff 28%,#fff8ea 58%,#ffc791 86%,rgba(255,196,141,0));
  box-shadow:0 0 14px rgba(255,224,184,.6);animation:glide 5.4s cubic-bezier(.45,.05,.3,1) infinite}
@keyframes glide{0%{left:-32%;opacity:0}12%{opacity:1}82%{opacity:1}100%{left:102%;opacity:0}}

/* ---------- 歌词条本体：永远贴着窗口底边，面板开合时不会跳动 ---------- */
#card{position:absolute;left:0;right:0;bottom:0;height:108px;display:flex;align-items:center;gap:20px;padding:0 36px 0 34px;cursor:grab}
#card.is-dragging{cursor:grabbing}
/* 跳动的声波：播放时律动，暂停时静止变暗 */
.pulse{display:flex;align-items:center;justify-content:center;gap:3.5px;width:26px;height:34px;flex:none}
.pulse i{display:block;width:3.5px;height:30px;border-radius:99px;transform:scaleY(.3);transform-origin:center;
  background:linear-gradient(180deg,#eaf4ff 0%,#bcd6ff 32%,#ffd0a0 76%,#ffab70 100%);
  box-shadow:0 0 10px rgba(255,196,140,.32), 0 0 6px rgba(150,195,255,.32);
  animation:beat 1.05s ease-in-out infinite alternate}
.pulse i:nth-child(1){height:15px;animation-delay:-.78s;animation-duration:1.16s}
.pulse i:nth-child(2){height:25px;animation-delay:-.30s;animation-duration:.92s}
.pulse i:nth-child(3){height:33px;animation-delay:-.62s;animation-duration:1.24s}
.pulse i:nth-child(4){height:23px;animation-delay:-.12s;animation-duration:.86s}
.pulse i:nth-child(5){height:14px;animation-delay:-.48s;animation-duration:1.08s}
@keyframes beat{from{transform:scaleY(.26);opacity:.6}to{transform:scaleY(1);opacity:1}}
body.paused .pulse i{animation-play-state:paused;opacity:.42;box-shadow:none}
body.paused .aurora{animation-play-state:paused}
body.paused .edge::after{animation-play-state:paused;opacity:.3}

.texts{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:4px}
.line-box{width:100%;min-width:0;overflow:hidden}
/* 当前句：蓝白 → 暖白 → 暖橙的渐变字，与播放页歌词同源 */
.line{display:inline-block;vertical-align:top;font-family:var(--lyric-font);font-size:29px;font-weight:400;line-height:1.2;letter-spacing:.05em;white-space:nowrap;color:transparent;
  background:linear-gradient(96deg,#b9dcff 0%,#e8f3ff 28%,#fff7eb 54%,#ffd7a8 80%,#ffb885 100%);
  -webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent;
  filter:drop-shadow(0 2px 10px rgba(2,8,20,.55));transform-origin:left center;
  transition:opacity .16s ease, transform .22s cubic-bezier(.22,.61,.36,1), filter .2s ease}
.line.is-wrap{display:block;white-space:normal;word-break:break-word;text-wrap:balance}
.line.is-swap{opacity:0;transform:translateY(7px);filter:blur(7px) drop-shadow(0 2px 10px rgba(2,8,20,.55))}
/* 下一句：低对比预告 */
.next{font-family:var(--lyric-font);font-size:calc(13.5px * var(--fs,1));font-weight:400;line-height:1.45;letter-spacing:.08em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
  color:rgba(206,221,243,.62);transition:opacity .2s ease, transform .2s ease}
.next:empty{display:none}
.next.is-swap{opacity:0;transform:translateY(4px)}
body.paused .line{opacity:.84}
body.paused .next{opacity:.55}

/* ---------- 控制面板：轻点 / 右键歌词条呼出，和歌词同在一条玻璃上，窗口向上长高 ---------- */
#panel{position:absolute;left:0;right:0;top:0;height:52px;z-index:5;display:flex;align-items:center;gap:8px;padding:0 18px 0 14px;white-space:nowrap;
  background:linear-gradient(180deg, rgba(7,12,24,.52), rgba(7,12,24,.20));
  border-bottom:1px solid rgba(190,214,255,.14);
  box-shadow:0 1px 0 rgba(255,255,255,.06);
  animation:panelIn .22s cubic-bezier(.2,.8,.2,1);transform-origin:50% 0}
#panel[hidden]{display:none}
@keyframes panelIn{from{opacity:0;transform:translateY(-7px)}to{opacity:1;transform:none}}
.pbtn{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 12px;border-radius:99px;border:1px solid transparent;background:transparent;color:#dbe6f6;font-family:inherit;font-size:12.5px;font-weight:600;letter-spacing:.03em;cursor:pointer;
  transition:background .16s ease, border-color .16s ease, color .16s ease, box-shadow .16s ease, transform .08s ease}
.pbtn svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round;flex:none}
#pMain{color:#ffe9cf;background:linear-gradient(160deg,rgba(255,205,148,.28),rgba(255,183,120,.09));border-color:rgba(255,208,156,.40);box-shadow:inset 0 1px 0 rgba(255,255,255,.20), 0 2px 10px rgba(255,170,100,.12)}
#pMain:hover{background:linear-gradient(160deg,rgba(255,208,152,.42),rgba(255,183,120,.16));border-color:rgba(255,214,166,.62);box-shadow:inset 0 1px 0 rgba(255,255,255,.26), 0 2px 14px rgba(255,170,100,.2)}
#pHide:hover{background:rgba(255,255,255,.08);border-color:rgba(200,220,255,.14);color:#f0f5ff}
.pbtn:active{transform:translateY(1px)}
.psep{width:1px;height:16px;background:rgba(200,220,255,.16);margin:0 4px;flex:none}
.pop{display:flex;align-items:center;gap:9px;font-size:12px;color:#c2cfe4;letter-spacing:.02em}
.pop input[type=range]{-webkit-appearance:none;appearance:none;width:116px;height:4px;border-radius:99px;margin:0;outline:none;cursor:pointer;
  background:linear-gradient(90deg,#8ec4ff 0%,#ffd09a var(--fill,100%)) 0 50% / var(--fill,100%) 100% no-repeat, rgba(255,255,255,.14)}
.pop input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:11px;height:11px;border-radius:50%;background:#fff4e4;box-shadow:0 0 0 3px rgba(255,196,136,.22), 0 1px 4px rgba(0,0,0,.5);cursor:grab}
.pop b{min-width:36px;text-align:right;font:600 11.5px/1 ui-monospace,Consolas,monospace;color:#ffd9ae}
.pfont{display:flex;align-items:center;gap:5px;font-size:12px;color:#c2cfe4;letter-spacing:.02em}
.pstep{height:26px;min-width:28px;padding:0 7px;border-radius:99px;border:1px solid rgba(196,218,255,.18);background:rgba(255,255,255,.05);color:#e6eefb;font-family:inherit;font-size:11.5px;font-weight:600;line-height:1;cursor:pointer;transition:background .15s ease, border-color .15s ease, transform .08s ease}
.pstep:hover{background:rgba(255,255,255,.12);border-color:rgba(200,220,255,.32)}
.pstep:active{transform:translateY(1px)}
button:focus-visible,.pop input:focus-visible{outline:1px solid rgba(255,216,160,.8);outline-offset:2px}
@media (prefers-reduced-motion:reduce){.aurora,.pulse i,.edge::after{animation:none}#panel{animation:none}.line,.next{transition:none}}
</style></head>
<body>
<div id="slab">
  <div class="bg">
    <i class="aurora a1"></i>
    <i class="aurora a2"></i>
    <i class="sheen"></i>
    <i class="grain"></i>
  </div>

  <div id="panel" role="toolbar" aria-label="桌面歌词控制" hidden>
    <button type="button" class="pbtn" id="pMain" title="还原并唤回音乐坞主界面"><svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="12.5" rx="2"/><path d="M8.5 20h7M12 16.5V20"/></svg><span>主界面</span></button>
    <button type="button" class="pbtn" id="pHide" title="隐藏桌面歌词（播放条上的桌面歌词按钮可再打开）"><svg viewBox="0 0 24 24"><path d="M3 3l18 18M10.6 6.1A9.8 9.8 0 0 1 12 6c5 0 8.5 6 8.5 6a15 15 0 0 1-3 3.7M6.2 8.2A15.6 15.6 0 0 0 3.5 12S7 18 12 18c1.2 0 2.4-.3 3.4-.8"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg><span>隐藏</span></button>
    <i class="psep" aria-hidden="true"></i>
    <label class="pop" title="调整整条歌词的不透明度"><span>不透明度</span><input type="range" id="pOpacity" min="30" max="100" step="5" value="100" aria-label="不透明度"><b id="pOpacityVal">100%</b></label>
    <i class="psep" aria-hidden="true"></i>
    <div class="pfont" role="group" aria-label="字号"><span>字号</span><button type="button" class="pstep" id="pFontMinus" title="减小字号" aria-label="减小字号">A−</button><button type="button" class="pstep" id="pFontPlus" title="增大字号" aria-label="增大字号">A+</button></div>
  </div>

  <div id="card">
    <div class="pulse" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></div>
    <div class="texts">
      <div class="line-box"><div id="line" class="line">音乐坞 · 桌面歌词</div></div>
      <div id="next" class="next"></div>
    </div>
  </div>

  <div class="edge" aria-hidden="true"></div>
</div>

<script>
const $ = (id) => document.getElementById(id);
const card = $("card"), line = $("line"), next = $("next"), panel = $("panel");
const opacityInput = $("pOpacity"), opacityVal = $("pOpacityVal");
let currentLyric = "", nextLyric = "", panelOpen = false;
let fontScale = 1, lastText = "", lastUp = "";
const timers = { line: 0, next: 0 };
const store = (key, fallback) => {
  try { const v = localStorage.getItem(key); return v == null ? fallback : v; } catch (_) { return fallback; }
};
const save = (key, value) => { try { localStorage.setItem(key, value); } catch (_) {} };

/* 太长的一句先缩字号，缩到下限仍放不下就分两行，不截成省略号。 */
function fitLine(el, text) {
  if (!text) return;
  const box = el.parentElement;
  const max = Math.round(29 * fontScale), min = Math.round(17 * fontScale);
  el.classList.remove("is-wrap");
  el.style.fontSize = max + "px";
  let size = max;
  while (size > min && el.scrollWidth > box.clientWidth + 0.5) {
    size -= 1;
    el.style.fontSize = size + "px";
  }
  if (el.scrollWidth > box.clientWidth + 0.5) el.classList.add("is-wrap");
}
function swapText(key, el, text, after) {
  clearTimeout(timers[key]);
  el.classList.add("is-swap");
  timers[key] = setTimeout(() => {
    el.textContent = text;
    if (after) after();
    requestAnimationFrame(() => el.classList.remove("is-swap"));
  }, key === "line" ? 130 : 90);
}
window.setLyric = (text, up, playing) => {
  text = String(text || ""); up = String(up || "");
  lastText = text; lastUp = up;
  document.body.classList.toggle("paused", !playing);
  if (up !== nextLyric) {
    nextLyric = up;
    swapText("next", next, up, null);
  }
  if (text && text !== currentLyric) {
    currentLyric = text;
    swapText("line", line, text, () => fitLine(line, text));
  }
};

/* 不透明度 / 字号：本机记住偏好；不透明度交给外壳对整块歌词窗做分层透明 */
const post = (payload) => { try { window.ipc.postMessage(JSON.stringify(payload)); } catch (_) {} };
function setOpacity(value, notify = true) {
  const v = Math.max(30, Math.min(100, Math.round(Number(value) / 5) * 5));
  opacityInput.value = String(v);
  opacityVal.textContent = v + "%";
  opacityInput.style.setProperty("--fill", ((v - 30) / 70 * 100) + "%");
  save("md.lyrics.opacity", String(v));
  if (notify) post({ action: "lyricopacity", value: v });
}
function setFont(value) {
  fontScale = Math.max(0.8, Math.min(1.35, Math.round(Number(value) * 20) / 20));
  document.documentElement.style.setProperty("--fs", String(fontScale));
  save("md.lyrics.font", String(fontScale));
  if (currentLyric) fitLine(line, currentLyric);
}
opacityInput.addEventListener("input", () => setOpacity(opacityInput.value));
$("pFontMinus").addEventListener("click", () => setFont(fontScale - 0.05));
$("pFontPlus").addEventListener("click", () => setFont(fontScale + 0.05));
setOpacity(store("md.lyrics.opacity", "100"));
setFont(store("md.lyrics.font", "1"));

/* 控制面板伸缩 / 还原主界面 / 隐藏 */
function setPanel(open, notify = true) {
  panelOpen = Boolean(open);
  panel.hidden = !panelOpen;
  if (panelOpen) {
    opacityInput.style.setProperty("--fill", ((Number(opacityInput.value) - 30) / 70 * 100) + "%");
  }
  if (notify) post({ action: "lyricpanel", open: panelOpen });
}
window.setLyricPanel = (open) => setPanel(Boolean(open), false);
const togglePanel = () => setPanel(!panelOpen);
$("pMain").addEventListener("click", () => post({ action: "lyricshowmain" }));
$("pHide").addEventListener("click", () => post({ action: "lyrichide" }));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && panelOpen) setPanel(false);
});

/* 按住拖动；轻点（位移 ≤ 4px）切换控制面板；右键也呼出面板 */
let pressing = false, dragging = false, startX = 0, startY = 0;
const postDrag = (x, y, end) => post({ action: "lyricdrag", x: Math.round(x), y: Math.round(y), end: Boolean(end) });
card.addEventListener("pointerdown", (e) => {
  if (e.button !== 0) return;
  pressing = true; dragging = false; startX = e.screenX; startY = e.screenY;
  try { card.setPointerCapture(e.pointerId); } catch (_) {}
  e.preventDefault();
});
card.addEventListener("pointermove", (e) => {
  if (!pressing) return;
  if (!dragging) {
    if (Math.hypot(e.screenX - startX, e.screenY - startY) <= 4) return;
    dragging = true;
    // 开始拖动就收起面板，避免窗口一边移位一边变高。
    if (panelOpen) setPanel(false);
    card.classList.add("is-dragging");
  }
  postDrag(e.screenX, e.screenY, false);
});
const release = (e, cancelled) => {
  if (!pressing) return;
  pressing = false;
  card.classList.remove("is-dragging");
  if (dragging) {
    dragging = false;
    postDrag(e.screenX, e.screenY, true);
  } else if (!cancelled) {
    togglePanel();
  }
};
card.addEventListener("pointerup", (e) => release(e, false));
card.addEventListener("pointercancel", (e) => release(e, true));
document.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  if (e.target.closest("#card")) togglePanel();
});
/* 点到窗口里面板与歌词条之外的地方收起；窗口失焦（比如点了桌面别处）也收起 */
document.addEventListener("pointerdown", (e) => {
  if (!panelOpen) return;
  if (e.target.closest("#card") || e.target.closest("#panel")) return;
  setPanel(false);
}, true);
window.addEventListener("blur", () => {
  pressing = false; dragging = false; card.classList.remove("is-dragging");
  if (panelOpen) setPanel(false);
});
try { window.ipc.postMessage(JSON.stringify({ action: "lyricready" })); } catch (_) {}
</script>
</body></html>"##;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    #[test]
    fn native_file_registration_pairs_lyrics() {
        let web = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../web");
        let local: server::LocalFiles = Arc::new(Mutex::new(HashMap::new()));
        let mut keys = HashMap::new();
        let entries = register_files(
            vec![web.join("tide.mp3"), web.join("tide.lrc")],
            "http://127.0.0.1:1/prefix/",
            &local,
            &mut keys,
        );
        assert_eq!(entries.len(), 1);
        assert!(
            entries[0]["url"]
                .as_str()
                .unwrap()
                .starts_with("http://127.0.0.1:1/prefix/api/local/")
        );
        assert!(
            entries[0]["lrcUrl"]
                .as_str()
                .unwrap()
                .contains("/api/local/")
        );
        let key = format!("tide.mp3:{}", entries[0]["size"].as_u64().unwrap());
        assert!(keys.contains_key(&key));
        assert_eq!(local.lock().unwrap().len(), 2);
    }

    #[test]
    fn platform_navigation_and_playlist_links() {
        let sites: V = serde_json::from_str(SITES).unwrap();
        assert!(nav_allowed(&sites["netease"], "https://music.163.com/#/my"));
        assert!(!nav_allowed(&sites["netease"], "http://music.163.com/"));
        assert!(!nav_allowed(
            &sites["netease"],
            "https://music.163.com.evil.example/"
        ));
        assert_eq!(
            canonical_playlist_url("netease", "https://music.163.com/#/playlist?id=123"),
            Some("https://music.163.com/playlist?id=123".into())
        );
        assert_eq!(
            canonical_playlist_url("qq", "https://y.qq.com/n/ryqq/playlist/555"),
            Some("https://y.qq.com/n/ryqq/playlist/555".into())
        );
        assert_eq!(
            canonical_playlist_url("netease", "https://music.163.com/"),
            None
        );
    }
}
