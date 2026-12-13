# 橙汁音乐 · 安卓版交接文档

> 本文件由「PC 版开发对话」在切分上下文时生成，用于把安卓版开发的全部上下文转交给新的对话。
> 新对话开始前请完整读一遍本文件，再动手改代码。

---

## 0. 一句话现状

安卓版**已经能在真机上跑通核心听歌闭环**（搜索 → 播放 → 三源 → 歌单 → 歌词 → 推荐 → 后台播放），
APK 11.3MB，走的是「C# 引擎原样编进 APK + 系统 WebView 加载同一套 Web 界面」的路线。
剩下的是打磨、补功能边界、修「回前台疑似重载页面」的问题。

---

## 1. 硬约束（务必遵守）

1. **合规红线**：README、发布说明、安装提示、Releases 文案里**不得出现 b站 / QQ音乐 / 网易云音乐**等平台名，改用「音源」「公开音源」「多源」。
   - 但**软件界面内部露出平台名是允许的**——用户 2026-12-13 明确说过「软件内暴露平台名称无所谓」，此前做过一次全局中性化又整体回滚了（`git checkout -- engine/src/app.js engine/src/index.html`），**不要再做第二次**。
   - 前端与引擎之间的内部协议标识（URL 里的 `bili` / `nc` / `qq`）不能改，`engine/src/app.js` 直接依赖。
   - 新建 C# 文件用中性文件名（如 `ParamCrypto.cs`），但既有 `bili-core.js` / `netease-core.js` / `qq-core.js` 是既有资产，等 js 引擎整体删除时一起消失，不要中途改名。
2. **界面方案已定**：复用现有 Web 界面（WebView 承载），不做原生 Compose。曾详细对比过 A/B，用户选 A，目的是两端共用一套 HTML/CSS/JS，改一处两边同步。
3. **首版范围已定**：核心听歌闭环优先。MV 播放、下载管理、评论、应用自更新**不在首版范围**，安卓端可以缺省或给兜底提示。
4. **安卓端不要重写引擎逻辑**：本机装了 `.NET Android` workload，直接编译 `src/Engine/**` 源码，保证与 PC 版逐字节一致。

---

## 2. 环境事实（都是踩过坑验证过的，别重新试）

| 项 | 值 |
| --- | --- |
| 项目根 | `F:\WorkBuddy\2026-12-10-13-37-10\chengzhi-music` |
| 安卓工程 | `chengzhi-music/android/` |
| 引擎源码 | `chengzhi-music/src/Engine/**/*.cs`（约 8200 行，Windows/Android 共用） |
| 前端源码 | `chengzhi-music/engine/src/`（`index.html` / `app.js` 4200 行 / `styles.css` / `mobile.css` / `mobile.js`） |
| Android SDK | `F:\AndroidDev\sdk`（platform-tools 37.0.3、platforms android-36 + android-37.0、build-tools 36.0.0 + 37.0.0、cmdline-tools 12.0） |
| JDK | `C:\Program Files\Android\openjdk\jdk-21.0.8` |
| TargetFramework | `net11.0-android`，`SupportedOSPlatformVersion=26`（Android 8.0） |
| 包名 | `cn.chengzhi.orangejuicemusic` |
| 启动 Activity | `cn.chengzhi.orangejuicemusic/crc645692c42373175acb.MainActivity` |
| 输出 APK | `android/bin/Release/net11.0-android/android-arm64/publish/cn.chengzhi.orangejuicemusic-Signed.apk` |
| 真机 | 华为 Mate 40 Pro / NOH-AN00 / API 36 / 序列号 `PQY5T21126016055` / `wm size` 1152x2376 / density 560 / CSS 视口 384x752 / dpr 3 |
| 构建命令 | `cd android && dotnet publish -c Release -f net11.0-android -r android-arm64`（约 2 分钟） |

**adb 相关坑**（每次都会踩，记牢）：
- `adb` 不在 PATH，用 `export PATH="/f/AndroidDev/sdk/platform-tools:$PATH"`。
- Git Bash 会做路径转换：推文件到设备要 `MSYS_NO_PATHCONV=1`；`adb install` 传路径要 `cygpath -w "$APK"`（adb.exe 是原生 Windows 程序）。
- 真机 `adb devices` 会间歇掉线（`device` → 空 → `device`），用 `adb kill-server && adb start-server` 重连。

---

## 3. 架构

```
APK
├── lib/arm64/libmonosgen / .NET 运行时
├── assemblies/OrangeJuiceMusic.Android.dll   ← 内含 src/Engine/** 全部源码（同一份）
├── assets/www/                                ← 前端（由 sync-web.sh 从 engine/src 同步）
└── res/                                       ← 图标、主题

启动流程：
MainActivity.OnCreate
  └─ AndroidEngineHost.StartAsync()     幂等
       ├─ CzPaths 指到 files/data，CZ_DATA / CZ_WEB_ROOT 环境变量喂给引擎
       ├─ 首次运行把 assets/www 解压到 files/www（用 LastUpdateTime 写 .asset-stamp 标记）
       ├─ 注册 SourceB → SourceA → SourceC → DownloadManager（顺序同 Windows，无 UpdateManager）
       └─ 引擎绑 127.0.0.1:随机端口，静态服务 files/www + /api/*
  └─ WebView.LoadUrl(BaseUrl)          ← 与桌面端同一套页面
       └─ 引擎 ↔ 前端只走 /api/*，与桌面端完全一致
```

### 关键设计决定

1. **不用 `HttpListener`**（这是 PC 版就定下的）：它对非管理员进程需要 `netsh http add urlacl`，安卓上没有这条件。引擎用的是 `TcpListener` 手写 HTTP/1.1（`CzHttpServer.cs`）。
2. **`IBrowserBridge` 抽象**（`src/Engine/IBrowserBridge.cs`，新增）：把 Windows 专用的 CDP 驱动抽成接口，`BridgeFactory.Create()` 用 `#if ANDROID` 分流到 `AndroidWebViewBridge`。`SourceA.cs` 里 `private readonly IBrowserBridge _bridge = BridgeFactory.Create();`。
3. **版本号读取**：安卓上 `version.txt` 跟着前端打包，`CzEngine.ApiVersion` 的候选路径已加上 `Path.Combine(CzPaths.WebRoot, "version.txt")`。
4. **裁剪设置**：`TrimMode=partial` + `AndroidLinkMode=SdkOnly`。激进裁剪会剪掉 System.Text.Json 的元数据，导致反序列化全 null。
5. **不引 AndroidX**：前台服务通知用原生 `Notification.Builder(context, channelId)`（minSdk 26 已支持），避免拉一堆依赖。
6. **明文 HTTP**：`usesCleartextTraffic="true"`。本地引擎是 `http://127.0.0.1`，不开会白屏。

---

## 4. android/ 目录逐文件职责

| 文件 | 职责 |
| --- | --- |
| `OrangeJuiceMusic.Android.csproj` | `EnableDefaultCompileItems=false`，显式 `<Compile Include="..\src\Engine\**\*.cs" Exclude="..\src\Engine\BrowserBridge.cs;..." />`；`<AndroidAsset Include="Assets\www\**" />` |
| `MainActivity.cs` | WebView 壳 + 启动遮罩 + 返回键桥接 |
| `AndroidEngineHost.cs` | 引擎幂等启动、`ExtractWeb()`、`CopyAssets()`、音源注册 |
| `AndroidWebViewBridge.cs` | 实现 `IBrowserBridge`：`ReadCookies()` 解析 `CookieManager.Instance.GetCookie("https://music.163.com")`；扫码三方法直接返失败让音源层走兜底 |
| `LoginActivity.cs` | 系统 WebView 打开登录页，`Handler` 每 700ms 轮询 cookie，出现 `MUSIC_U`/`MUSIC_A` 自动关窗回传；`KeepInsideClient` 只放行 `163.com`/`126.net`/`126.com` |
| `LoginFlow.cs` | `TaskCompletionSource<JsonObject>` 中转，引擎后台线程调 `ShowAsync()` 后 `RunOnUiThread` 起 Activity |
| `AppState.cs` | `WeakReference<Activity>` 记录前台 Activity（注意 CS0165 写法，见第 6 节） |
| `AppLog.cs` | logcat（tag `OrangeJuice`）+ `files/app.log`，256KB 轮转 |
| `PlaybackService.cs` | 前台服务保活，`ForegroundServiceType=TypeMediaPlayback`，channel `cz_playback`，id 1001 |
| `AndroidManifest.xml` | `usesCleartextTraffic`、`largeHeap`、`resizeableActivity`；权限：INTERNET / ACCESS_NETWORK_STATE / WAKE_LOCK / FOREGROUND_SERVICE / FOREGROUND_SERVICE_MEDIA_PLAYBACK / POST_NOTIFICATIONS |
| `Resources/values/colors.xml` | `cz_bg=#13100D`、`cz_accent=#FF8A3D`、`ic_launcher_background=#FFB067` |
| `Resources/mipmap-*/appicon*.png` | 用 Pillow 从 `src/Assets/icon_256.png` 生成；adaptive icon 前景占 108dp 画布中间 68% |
| `sync-web.sh` | `engine/src` → `android/Assets/www`，顺带复制 `version.txt` |
| `install-device.sh` | 一键：同步 → 编译 → 装机 → 启动 → 拉日志 → 截图 |

### MainActivity 生命周期要点（这段逻辑很容易改坏）

```csharp
protected override void OnResume()
{
    base.OnResume();
    AppState.Attach(this);        // 引擎侧要弹登录页时需要前台 Activity
    PlaybackService.Stop(this);   // 回前台就不需要常驻通知
    EnsureNotificationPermission();  // Android 13+ 要用户授权
}

protected override void OnPause()
{
    AppState.Detach(this);
    // 刻意不调 _web.OnPause()：那会连同音频一起暂停，切后台就断歌
    base.OnPause();
    if (!IsFinishing) PlaybackService.Start(this);
}
```

`OnBackPressed()`：先 `EvaluateJavascript("window.czAndroidBack()")`，返回 `'1'` 表示前端已消费（关了详情页/歌词页/抽屉），否则 `if (_web.CanGoBack()) _web.GoBack()`，再否则双击退出（2 秒内两次）。

WebView 设置关键项：`MediaPlaybackRequiresUserGesture=false`（否则播下一首被拦）、`MixedContentMode=AlwaysAllow`（页面 http、封面音频 https）、`DomStorageEnabled=true`。

---

## 5. 前端移动适配

只在 `@media (max-width: 760px)` 生效，桌面端零回归（已复验：`cardBg` 浅橘渐变、翻页 `scrollLeft 2 → 868`、`scrollbarWidth: none`）。

`engine/src/mobile.css`（约 9KB）关键规则与**理由**：

```css
/* 桌面端必须彻底隐藏，否则 scrim 挡住指针事件（Playwright 报 body intercepts pointer events） */
.cz-burger, .nav-scrim { display: none; }

@media (max-width: 760px) {
  /* 用 left 不用 transform：华为 WebView 对 fixed + translateX(百分比) 处理不一致，
     实测会产生 sideLeft:0 —— 抽屉收不起来、右侧内容被遮住 */
  .sidebar {
    position: fixed; top: 0; bottom: 0; left: -82vw; z-index: 70;
    width: 80vw; max-width: 306px; height: 100dvh;
    transition: left .26s cubic-bezier(.4,0,.2,1);
  }
  .app.nav-open .sidebar { left: 0; }

  /* 有系统返回键，这两个按钮让出宽度给搜索框 */
  #btnBack, #btnForward { display: none; }
  /* 桌面端 .top-right{margin-right:180px} 会把搜索框挤成 70px */
  .search-wrap { flex: 1 1 auto; min-width: 0; margin: 0; }
  .suggest-panel { top: 40px; max-height: 44vh; }

  .card-grid { grid-template-columns: repeat(auto-fill, minmax(102px, 1fr)); gap: 10px; }
  .row-head { display: none; }        /* 序号/专辑/时长在手机上挤成一团 */

  .player {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas: "song ctrl" "prog prog";
    padding: 8px 12px calc(9px + env(safe-area-inset-bottom, 0px));
  }
  .p-center { display: contents; }    /* 控件子元素落到父网格 */
  .p-song .icon-btn { display: none; }/* 收藏/评论/MV/下载收进详情页 */
  .p-right { display: none; }
  .lyric-page { inset: 0 !important; }
  .dr-nav { opacity: .55 !important; pointer-events: auto !important; } /* 触屏无 hover */
}
```

`engine/src/mobile.js`（约 6KB，不碰 `app.js` 既有逻辑）：
- `initDrawer()`：注入 `#czBurger` 汉堡按钮 + `.nav-scrim`，导出 `window.__czIsNavOpen` / `__czCloseNav`。
- `initSearchPanelGuard()`：修竞态——回车提交搜索后，迟到的联想响应会把面板重新 `add('show')` 盖住结果列表。回车后 `close()`，再 300ms / 1200ms 各补一次；另加文档级 click 捕获关闭。
- `window.czAndroidBack()`：依次关 modal-mask → lyricPage → drawer → 侧栏 → suggestPanel，返回 bool。
- boot 诊断：`console.log('[cz] boot ' + JSON.stringify({w,h,dpr,narrow,sideLeft,sideW,navOpen,hasMobileCss}))`，安卓壳把它转进 logcat。

`index.html` 里在 `styles.css` 后加 `mobile.css` 的 `<link>`，在 `app.js` 后加 `mobile.js` 的 `<script>`。

---

## 6. 已解决的编译/运行错误（照抄可避坑）

| 报错 | 解法 |
| --- | --- |
| `XA5207 找不到 API 37.0 的 android.jar` | `sdkmanager "platforms;android-37.0" "build-tools;37.0.0"` |
| `CS0165 使用未赋值局部变量 a`（`AppState.Current`） | 先 `var weak = _current;` 再 `Activity activity; return weak.TryGetTarget(out activity) ? activity : null;` |
| `CS0104 DownloadManager 不明确` | 全限定 `new OrangeJuiceMusic.Engine.Sources.DownloadManager(...)` |
| `CS0234 OrangeJuiceMusic.Android 中不存在 Util` | 根命名空间遮蔽了 `Android`，改 `global::Android.Util.ComplexUnitType.Sp` |
| `CS1061 TextView 无 SetGravity` | 用属性 `bar.Gravity = GravityFlags.Center;` |
| `CS0428 方法组 CanGoBack 无法转 bool` | `_web.CanGoBack()` |
| `CS0234 Java.Lang 中不存在 System` | `Java.Lang.JavaSystem.CurrentTimeMillis()` |
| `CS1955/CS0572/CS0119 MessageLevel` | `OnConsoleMessage` 里被解析成嵌套类型名，只打 `msg.Message()`，不碰 level |
| `CS0246 找不到 AndroidWebViewBridge` | 全限定 `global::OrangeJuiceMusic.Android.AndroidWebViewBridge()` |
| `CS0103 不存在 ForegroundService` | `global::Android.Content.PM.ForegroundService.TypeMediaPlayback` |

环境层面的失败（**别再重复尝试**）：
- 模拟器起不来：`x86_64 emulation currently requires hardware acceleration!` / `Unable to open AEHD device: ERROR_ACCESS_DENIED`。`HypervisorPlatform` 与 Hyper-V 都 Disabled，`Enable-WindowsOptionalFeature HypervisorPlatform -NoRestart` 返回 `RestartNeeded: False` 但无效；`extras;google;Android_Emulator_Hypervisor_Driver` 已被 Google 从 SDK 移除。**需要重启系统**（未做，不擅自做）。所以走「Playwright 手机视口 + 真机」两条腿。
- `sc.exe` 被沙箱黑名单拦截。
- `Add-Type -AssemblyName System.Drawing` 被安全策略拦（运行时编译 .NET），生成图标改用 `python -m pip install pillow`。

---

## 7. 验证手段（已验证可用的三条）

**A. 真机 UI 探针 + 截图**
```bash
export PATH="/f/AndroidDev/sdk/platform-tools:$PATH"
adb shell am force-stop cn.chengzhi.orangejuicemusic
adb logcat -c
adb shell am start -n cn.chengzhi.orangejuicemusic/crc645692c42373175acb.MainActivity
sleep 7 && adb logcat -d | grep -a "OrangeJuice"
# 期望：js: [cz] boot {"w":384,"h":752,"dpr":3,"narrow":true,"sideLeft":-315,"sideW":306,"navOpen":false,"hasMobileCss":true}
#       webview: 首页已加载 http://127.0.0.1:<随机端口>/
adb exec-out screencap -p > /tmp/shot.png   # 1152x2376（override 后）
```

**B. 后台播放到底有没有在放（帧计数法，最硬的证据）**
```bash
adb shell dumpsys media.audio_flinger | grep -aE "25308\s+[0-9]+"
# 看 Server 列（十六进制帧数），48000 帧 = 1 秒
# 2026-12-13 实测：前台 0x000AFC80(15.0s) → 退后台 3s 0x000D8900(18.5s) → 再 10s 0x0013DD00(27.1s)
# 结论：退到后台音频持续推进，后台播放成立
adb shell dumpsys audio | grep -a "10872"     # 应出现 state:started
adb shell dumpsys activity services | grep -a -A2 PlaybackService
# 期望：isForeground=true foregroundId=1001 foregroundNoti=Notification(channel=cz_playback ...)
```

**C. Playwright 手机视口端到端**（不需要设备，改前端时最快）
```bash
node tools/e2e-mobile.js      # 输出 SEARCH / PLAY / LYRIC / ERRORS
node tools/ui-mobile.js       # 输出 PROBE / NAV / ERRORS
# 384x752 实测：SEARCH {"rowCount":79,"firstText":"01晴天QQ周杰伦04:29"}
#                PLAY {"paused":false,"readyState":4,"duration":270,"title":"晴天","artist":"周杰伦"}
#                LYRIC {"open":true,"lines":173}   ERRORS []
```
配套还有 `tools/engine-serve/`（只跑引擎不开界面，打印 `BASE_URL`，用于不打包直接用浏览器调前端）。

---

## 8. 已知问题与待办（按优先级）

**P0 —— 回前台疑似重建页面**
用户实测：按 Home 退后台十几秒再回前台，播放条变成另一首歌、进度 00:00/00:00、按钮是播放三角。
`logcat` 里 `webview: 载入 ...`（写在 `BootAsync` 里，只有 `OnCreate` 会走）再次出现，说明 Activity **被重建过**。
但另一轮测试里 `pidof` 前后都是 25308（进程没死），所以更像是 WebView 渲染进程被回收后重载，或华为的 Activity 管理回收了 Activity。
下一步：
1. 在 `OnCreate` / `OnDestroy` / `OnSaveInstanceState` / `OnRestoreInstanceState` 里各打一条日志，确认到底哪条路径触发。
2. 短期兜底：前端在 `beforeunload` / `pagehide` 时把 `{songId, currentTime}` 写 localStorage，boot 后若检测到「是恢复而非首次进入」则 `audio.currentTime = saved` 续播。
3. 中期方案（若要彻底稳）：音频播放从 WebView 的 `<audio>` 挪到原生 `MediaPlayer`/ExoPlayer，WebView 只做 UI。这会动 `app.js` 的播放器核心，需评估。

**P1 —— `/api/version` 显示 `v0.0.0.0`**
已加 `Path.Combine(CzPaths.WebRoot, "version.txt")` 候选 + `version.txt` 打进 assets，**但尚未在真机复验**。复验命令：打开应用看侧栏底部版本号，或 `adb logcat -d | grep -a version`。

**P1 —— 移动端细节尚未逐项真机确认**
汉堡抽屉展开/收起动画、搜索建议面板 44vh 高度是否挡结果、歌词页全屏布局、卡片 3 列网格在 384 宽下的观感。

**P2 —— 范围外功能兜底**
MV 播放、下载管理、评论、应用自更新在安卓端未接入。当前表现可能是点了没反应或报错，应统一改成「安卓版暂不支持」的友好提示。

**P2 —— 工程未提交**
`android/` 整个目录、`src/Engine/IBrowserBridge.cs`、`engine/src/mobile.css`、`engine/src/mobile.js`、`engine/src/index.html` 的两行引用、`tools/engine-serve/`、`tools/ui-mobile.js`、`tools/e2e-mobile.js`、`.gitignore` 的新增项，**全部尚未 `git add`/`commit`**。开工前建议先提交一次基线。

**P3 —— 体积**
APK 11.3MB（Release / arm64 / SdkOnly 裁剪）。若要上架多架构，`android-arm64` 之外再加 `android-arm` 会翻倍，建议用 AAB 分包。

---

## 9. 相关但有边界的资产

- 桌面端同样带上了 `mobile.css` / `mobile.js`：窗口拉窄到 `<760px` 会进移动布局。**这是有意为之**，不是 bug。
- 桌面端的 `BrowserBridge.cs` 已改为实现 `IBrowserBridge`（只改 `class` 声明一行），`tools/engine-check/` 编译通过，证明接口抽取没破坏 PC 引擎。
- 仓库：`huazhuangwuhui/orange-music`（public）。本机 curl 连不通 api.github.com，发版脚本 `tools/release-publish.js` 用 Node fetch 且必须先 `dns.setDefaultResultOrder('ipv4first')`。

---

## 10. 新对话怎么开局

把下面这段发给新对话即可（本文件路径已经写在里面）：

> 只做橙汁音乐安卓版的开发。先完整读 `F:\WorkBuddy\2026-12-10-13-37-10\chengzhi-music\android\HANDOVER.md`，
> 那是上一段对话的完整交接：架构、环境、踩过的坑、验证方法、待办全在里面。
> 读完先不要改代码，用三句话向我复述现状和 P0 问题，然后我们再决定从哪开始。
