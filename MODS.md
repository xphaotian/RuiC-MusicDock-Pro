# Pro 强化说明（相对上游 v2.1.1）

[RuiC-MusicDock Pro](https://github.com/xphaotian/RuiC-MusicDock-Pro) 基于 [HRuiCcc/RuiC-MusicDock](https://github.com/HRuiCcc/RuiC-MusicDock) **v2.1.1**（MIT）。
下面按主题列出相对 v2.1.1 的改动与涉及的主要文件；上游已有、本分支未动过的功能不在此列。
改动全部围绕一件事：**让播放器更好伺候一堆多年攒下来的本地文件**。

## 1. 本地音乐：只引用，不复制

- 新模块 `native/src/localref.rs`：递归扫描文件夹（跳过点目录、回收站、`node_modules`、符号链接），读取标签、时长、内嵌封面、同名 `.lrc`。
- SQLite 新增 `local_roots` / `local_tracks` / `local_covers` 三张表；曲库只存索引，**音频留在原文件夹，不复制**。
- 接口：`GET localref`、`POST localref/{import,remove,open-root}`；单曲 `/api/localref/<id>/stream`（Range）、`cover`、`reveal`、`tags`（写回原文件并写／删同名 `.lrc`）、`refresh-tags`、`lyrics`、`musictag`。
- 原文件被移动或删除会标成「文件已不在」，重新扫描自动清理失效索引（不动磁盘）。
- 「文件夹来源」弹窗：查看路径／歌曲数／占用、打开文件夹、重新扫描、移除索引（不删原文件）。
- 兼容旧版：检测浏览器 IndexedDB 里的旧副本，可「选原文件夹并清理」或直接删除（二次确认）。浏览器版仍保留原来的导入副本方式。

## 2. 标签状态、筛选与 MusicTag 批量补齐

- 标签状态 `tag_state`：`ok` / `missing`（没有标题和歌手）/ `suspicious`（只标了一半、歌手像来源串、歌名与歌手相同、歌名是「未知／未命名」等）；行内徽标「· 无标签」「· 可疑标签」。
- 补充状态「缺封面/歌词」：标签正常，但既没有内嵌封面也没有歌词。
- 标签筛选（第 11 轮从原生 `<select>` 换成自定义下拉）：全部标签 / 待更新信息 / 无标签 / 可疑标签 / 缺封面或歌词 / 信息完整，每项带数量角标；支持 ↑↓ / Home / End / Esc / Enter，点外部关闭。图标来自 IconPark。
- 「选中待处理 (N)」：一键选中所有信息待更新的本地歌曲，自动清掉并展开挡路的筛选与折叠；提示按类别汇总数量。
- 批量 MusicTag：`POST api/localref/musictag` 一次把多首原文件交给 MusicTag；后台每 2.5 秒轮询文件变化，自动读回标签并刷新曲库；顶部监听条显示进度，可手动读回／停止，刷新后继续监听；MusicTag 退出后一段时间无变化自动结束。
- 手动「读回标签」：只从原文件重读标签刷新索引，不改文件。

## 3. 标签 / 歌词编辑与联网匹配

- 新模块 `web/tagedit.js`：曲库行、搜索结果、发现页曲目三处右键菜单（播放／加入歌单／编辑标签与歌词／用 MusicTag 编辑／从文件重新读取标签／在文件夹中显示／下载专辑封面／删除）。
- 编辑弹窗 10 个字段（标题、歌手、专辑、专辑歌手、年份、流派、音轨、碟片、备注、歌词）＋「联网匹配标签」＋「获取歌词」。
- `native/src/media.rs`：基于 lofty 读写 ID3v2 / Vorbis / MP4 / RIFF / AIFF / APEv2，支持 APEv2 的 `Cover Art (front)` 封面；`POST tags/read`、`POST tags/edit`。
- `POST/GET musictag/stage` 系列：把本地引用歌曲暂存一份副本交给 MusicTag 编辑再读回（14 天自动清理）。
- 无歌词时自动联网匹配（歌名规范化 + 歌手 + 时长打分，网易云 / 酷我 / 酷狗），结果写回索引并缓存；酷狗 LRC 歌词兜底。
- 歌词实体解码：`&apos;`、`&#39;` 等 HTML 实体统一还原。

## 4. APE 等无损格式与可选 ffmpeg

- `TRANSCODE_EXTS = ape / wma / alac / aiff`：首次播放用 ffmpeg 转成 FLAC 缓存到 `<MUSICDOCK_HOME>/transcode/`，之后直接复用（支持 Range）；`localref/cache`、`localref/cache-clear` 统计与清理；移除索引时同步清缓存。
- ffmpeg 查找顺序：`MUSICDOCK_FFMPEG` → 程序同目录 → 程序目录 `tools/`。仓库不提交 `ffmpeg.exe`（LGPL 二进制），说明见 `native/vendor/ffmpeg-NOTICE.txt`。
- APE 的 APEv2 封面读取、写回；APE／ALAC／AIFF／WAV 等无损格式统一按无损排序。

## 5. 曲库浏览与整理

- 排序：添加时间／歌名／音质／来源／大小，表头点击排序。
- 分组：无／按文件夹／按歌手；分组可折叠（组头数量 +「已折叠 · 点击展开」，Enter／空格可切换），两种分组的折叠分别记忆；工具条「全部折叠 / 全部展开」；输入筛选或标签筛选时强制展开，清空后恢复；全选与批量操作只作用于可见项；定位当前歌曲时自动展开所在组。
- 多选：复选框、Shift 连选、全选；批量栏（播放／加入歌单／移除／取消，以及 MusicTag 批量匹配、读回标签）。
- 整行与双击播放、拖拽文件或文件夹导入、导入进度弹窗、「重新扫描」增量更新。
- 曲库头部滚动吸顶：标题、统计、工具条吸在顶栏下方，吸顶后自动收紧并加底部阴影。
- 曲库行点赞按钮常显。

## 6. 歌单与「我喜欢」

- 本地歌单（`localStorage` `musicdock.playlists.v1`）：新建／重命名／删除、选歌弹窗批量加、整单播放、队列「存为歌单」、失效引用标记与清理。
- 队列 4 种模式（顺序／列表循环／单曲／随机）与洗牌序列；播放会话与进度记忆。
- 点赞：曲库行与播放条上的爱心（`#playerLike`）。首次点赞自动创建「我喜欢」歌单（固定 `id=liked`），已有同名歌单则沿用；在歌单页手动移除会同步熄灭爱心；数据保存在本机。

## 7. 播放体验

- 全屏沉浸（`web/immersive.js`）：F／F11／Esc；隐藏顶栏、放大封面与歌词；控制栏 2.6 秒无操作自动收起；底边进度光带；右上角「退出全屏」；桌面壳走 `set_fullscreen` IPC。
- 桌面歌词窗（`native/src/shell.rs`）：置顶、可拖动、圆角玻璃卡、冷蓝暖橙柔光、声波脉冲、渐变文字、下一句、切句过渡；轻点或右键呼出控制面板（主界面、隐藏、不透明度 30–100%、字号 A−/A+），偏好本地保存。
- 播放条（第 12 轮）：去掉音源徽标；中间控制区 = 爱心 · 列表循环 · 上一首 · 播放 · 下一首 · 播放列表 · 全屏；最大宽 1400 → 1720px（沉浸 1180 → 1560px），窄窗口逐档收紧。
- 播放条点击歌名／封面：定位当前曲目来源（歌单 → 切歌单页并滚动高亮；曲库 → 切回曲库并自动清筛选；其他 → 回播放页）。
- 歌词逐句同步 + ±0.5s 偏移保存、点词跳转；无歌词时的回退卡片。
- 睡眠定时（15/30/45/60 分钟或播完当前）；媒体键（播放暂停／下一首／上一首／停止）；试听失败自动换源。

## 8. 窗口与顶栏

- 无边框自绘标题栏（`web/chrome.js` + `shell.rs`）：顶栏空白处拖动、最小化／最大化还原／关闭到托盘；全屏时自动隐藏；系统边缘缩放保留。
- 托盘与单实例：关闭主窗驻留托盘；再次启动唤回已有实例；托盘菜单（显示／播放暂停／下一首／上一首／桌面歌词／退出）。
- 顶栏：新 logo（深色圆角方块 + 暖橙声波），右侧合并成一枚玻璃胶囊，工具按钮悬停滑出，扫码登录收进设置页。

## 9. 发现页、账户与其它

- 发现页（`web/discover.js`）：网易云（8 榜）／QQ（14 榜）／酷狗（8 榜）榜单聚合，`api/charts`、`api/chart`；发现页「扫码登录 / 官网扫码」按钮。
- 搜索旁新增 HiFiTi 搜索入口（`native/sites.json` 的 `hifiti`）。
- `--serve` 把服务地址写入 `$MUSICDOCK_HOME/serve-url.txt`（方便调试与自动化测试）。
- Windows 上屏蔽 WebView2 原生右键菜单（主窗与歌词窗），输入控件放行。
- 本地曲库播放时若原文件丢失，给出提示并阻止误跳下一首。

## 10. 相对 v2.1.1 的改动文件

| 类别 | 文件 |
| --- | --- |
| 新增 Rust | `native/src/localref.rs` |
| 修改 Rust | `native/src/{db,media,server,shell,sources,main}.rs`、`native/src/schema.sql`、`native/Cargo.toml`、`native/Cargo.lock`、`native/sites.json` |
| 新增资源 | `native/tray_icon.rgba`、`native/vendor/ffmpeg-NOTICE.txt`、`docs/mod-screenshots/*` |
| 新增前端 | `web/{chrome,discover,immersive,localfiles,playlists,tagedit}.js` |
| 修改前端 | `web/{app,player,lyrics,rows,accounts}.js`、`web/index.html`、`web/glass.css`（改动样式集中追加在文件末尾一段） |
| 未改动 | `musicdock/`（Python 后端）、`mobile/`、`packaging/`、`scripts/`、`tests/` |

## 11. 测试

- 仓库不带作者的测试夹具（含版权音频，不入库）。本地另有一套 API 与 Playwright E2E 回归脚本，覆盖引用模式、APE 转码缓存、标签状态与 MusicTag 自动读回、分组折叠、标签筛选与吸顶、点赞歌单、全屏、桌面歌词、播放条几何与多宽度适配等。
- 上游自带的 Rust 单元测试（`cargo test`，9 项）保持通过；Python 后端未改动。
- 只验证了 Windows 10/11 x64；Linux 与 macOS 没有实际跑过。
