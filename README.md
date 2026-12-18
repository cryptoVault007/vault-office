# VaultOffice

VaultOffice 是一个可以独立运行的桌面文档编辑器，也可以由 CryptoVault 启动，用于编辑加密容器中的文档。

**首次拉取**　仓库包含编辑器源码和构建脚本，编辑内核 `resources/office.asar` 需要另行准备。独立使用请先看[单独运行 VaultOffice](#单独运行-vaultoffice)。与 CryptoVault 联调时由桌面构建命令自动准备内核。

## 许可证与源码

VaultOffice 自有代码采用 [GNU Affero General Public License 第 3 版](LICENSE)（`AGPL-3.0-only`），包括编辑器、[受管协议规范](PROTOCOL.md)、Rust 通信端、[示例宿主](examples/managed-host.cjs)及其[通信模块](protocol.cjs)。第三方材料适用各自的许可证，详见 [NOTICE](NOTICE) 和 [第三方依赖](THIRD-PARTY.md)。

[源码获取说明](SOURCE.md)列出了本仓库与外部内核的范围。`package.json` 中的 `private` 表示不向 npm 发布此包。

## 编辑器功能

独立编辑器使用 Tauri 2 和 Rust，在 Windows、macOS、Linux 上分别使用 WebView2、WKWebView、WebKitGTK 4.1。DOCX、XLSX、PPTX 和 CSV 可以编辑，按 Ctrl+S 保存到本地或容器中的原文件。只读挂载、缺少写入权限的文件和 PDF 只能查看。CryptoVault 主程序通过协议 v2 将容器内容交给独立进程，文件字节只通过继承管道或窗口内存传递。

CSV 保存为单张工作表的文本数据，保留打开时识别的编码、BOM 和行尾。若新增了其他工作表，或原编码无法表示新输入的字符，窗口会提示原因，并保留未保存的修改。

直接打开本地文件时，「文件 → 另存为」或 Ctrl+Shift+S 会将当前内容保存为副本，原窗口仍对应原文件。还可以从文件菜单打印或使用编辑器的 AI 助手。从 CryptoVault 容器打开时，无论容器是否可写，编辑器都会关闭另存为、下载、打印和 AI。容器文件的导出由 CryptoVault 文件列表管理。

本地文件的 AI 助手默认关闭，可以在侧栏开启，再选择本机 GGUF 模型或配置兼容的模型服务。模型缓存和服务设置仅在当前文档窗口内有效。

## 编辑与兼容性

- **页面布局**　简体中文界面新建空白文档默认使用 A4，常规页边距为上下 2.54 厘米、左右 3.175 厘米。打开已有文档沿用原页面设置。「布局」中的左右缩进按字符、段前段后按行调整。
- **保存检查**　编辑后保存或另存为本地副本时，程序会在写入前尝试独立重开导出文件。重开失败或目标文件在此期间发生变化时中止写入。对复杂模板，仍应核对字体、页码和打印预览。
- **段落**　光标放在段落内或选中多段，右键选「段落…」，也可点「开始」段落组右下角的小箭头。在「缩进和间距」中将「特殊格式」设为「首行缩进」，默认「缩进值」为 2 字符。可以改数值、选悬挂缩进、设左右缩进、段前段后行数、行距和分散对齐。预览后点「确定」。右侧段落面板的修改即时生效。输入 `1 cm` 或拖动标尺可改用固定长度。正文保留可定位的拼音指南和着重号，画布显示基字，暂不能编辑注音。
- **目录**　把光标放在自动目录内，右键「更新域」或按 F9，选「仅更新页码」或「更新整个目录」。也可从「引用 → 更新目录」选择范围。全选后按 F9 批量更新域。简单 TOC 域会转成复合域，外层锁定时不改目录标题。手工输入的目录要先换成自动目录。
- **校对**　本地可编辑 DOCX 使用「审阅 → 拼写检查」或 F7，支持替换建议和忽略。使用 Windows 系统拼写服务、macOS NSSpellChecker 或 Linux Enchant 2。可用语言取决于已安装的词典，缺少英语词典时只检查部分常见误拼。
- **表格**　支持 LET、内联和工作簿命名 LAMBDA、ISOMITTED、PERCENTOF、REDUCE、SCAN、MAP、BYROW、BYCOL、MAKEARRAY、DBCS，以及 GROUPBY 和 PIVOTBY 的单字段聚合子集。数组计算有规模限制。规划求解支持同表有界整数、二进制、全不相同约束和最多一个有界连续变量的一次或二次混合模型，最多检查 10,000 个候选解。检测到不支持的公式重算或关键数据模型部件丢失时会拦截保存。
- **获取数据**　在本地可编辑 XLSX 中选择带标题的连续区域或表格内的单元格，点「数据 → 获取数据 → 从表格/区域」。支持选列、单条件筛选、排序、去重并加载到新工作表，最多 100 列、10 万格。结果通过动态数组公式随固定源区域重算。暂不支持完整的 Power Query M、Power Pivot DAX、外部数据刷新或通用非线性求解。
- **演示**　在放映下拉菜单选择「自定义放映…」或「演讲者视图放映」。本地无水印演示可在扩展屏显示幻灯片，主屏保留计时和备注。没有扩展屏时使用同屏视图。「插入」可添加本地 WAV、MP3 或 MP4。「文件 → 下载为」可按固定时长导出可见幻灯片的静态画面，MP4 或 WebM 格式取决于系统 WebView 的编码能力。暂不录制旁白、动画、切换或嵌入媒体的播放过程。
- **新建与转换**　本地文档窗口的文件菜单可以新建空白 DOCX、XLSX、PPTX。Ctrl+N 或 ⌘N 新建同类文档。DOTX、XLTX、POTX、PPSX 以可编辑副本打开。DOC、XLS、PPT、XLSB 可转换为新文件。DOCM、XLSM、PPTM 仅支持转换为无宏副本，不执行 VBA 或 ActiveX。含签名、控件、宏表或不明依赖的文件可能被拒绝。转换后需核对版式、公式及对象。限制编辑和工作表保护仅用于可写的本地 DOCX 和 XLSX，不提供打开密码加密。
- **本地恢复**　可写文档修改后，空闲 30 秒或持续编辑约 5 分钟时写入同目录的隐藏文件 `.vaultoffice-*.recovery`。**草稿未加密**，在共享目录、移动介质或同步目录中也可能随原文件保存或同步。异常退出后重新打开原件可选择恢复、放弃或保留草稿。原件已改变时只能将草稿另存为新文件。手动保存或明确放弃修改后会清理本窗口的草稿。容器及只读文件不创建这种草稿。

### 回归检查

在项目根目录运行 `node --test "office/*.test.cjs" "examples/*.test.cjs"` 和 `cargo test --locked --manifest-path src-tauri/Cargo.toml`。若内核在构建目录，将 `VAULTOFFICE_QA_RUNTIME` 指向包含 `resources/office.asar` 的目录。没有内核时，依赖内核的测试会跳过。旧格式样本测试另需同级桌面仓库的 `public/templates`。

在 Windows、macOS、Linux 分别用实际窗口复核。新建文档输入中文，设首行 2 字符，将 12 磅改为 18 磅，保存重开应仍为 2 字符。修改标题后分别验证仅更新页码、更新整个目录和锁定目录。再核对工作簿的重算、演示文稿的放映顺序，以及本地文件的异常退出恢复。容器和只读窗口不应开放本地写入功能。

## 构建独立程序

准备 Rust 稳定工具链、Node.js 22 和锁定的编辑内核。Windows 使用 Visual Studio C++ 桌面工具与 WebView2 Evergreen。macOS 使用 Xcode Command Line Tools。Debian 或 Ubuntu 使用构建工具、pkg-config、libwebkit2gtk-4.1-dev、libgtk-3-dev、libayatana-appindicator3-dev、librsvg2-dev、libssl-dev、libxdo-dev、libdbus-1-dev 和 libwayland-dev。Linux 运行时使用 Zenity 显示三选项关窗确认框。Linux 构建应在对应架构发行版上进行。

### 与 CryptoVault 联调

需要两个仓库的读取权限。先看桌面仓库 `codex/builtin-office` 分支的 `docs/本地开发启动.md`，按其中的配套提交检出本仓库。默认将 `cryptoVault` 和 `vault-office` 放在同一个父目录。若放在其他位置，将环境变量 `CRYPTO_VAULT_VAULT_OFFICE_ROOT` 设为本仓库根目录的绝对路径。

以下是 Windows x64 的最短验证步骤。从本仓库根目录开始，假设两个仓库平级。只验证本地 DOCX 无需启动完整桌面端。

~~~powershell
npm ci --include=dev --ignore-scripts
Set-Location ../cryptoVault
npm install --include=dev
npm run test:office -- normal docx
~~~

测试会先构建编辑器，再对文档副本执行编辑和保存验证。看到 `PASS` 即成功。只构建时在桌面仓库执行 `npm run build:office:standalone -- --arch x64`，最后一行是构建目录，内有 `VaultOffice.exe`。桌面构建产物位于 `cryptoVault/out/vault-office-dev`，不会自动写入本仓库的 `resources`。

### 单独运行 VaultOffice

在本仓库根目录安装依赖。已有匹配的 `office.asar` 时，将它放到 `resources/office.asar`，直接跳到启动步骤。

~~~powershell
npm ci --include=dev --ignore-scripts
~~~

没有内核时，可在联网的 Windows 构建机用 PowerShell 获取固定版本的公开资源层。以下命令校验 SHA-256 后再解压。已有解压好的同版本 `public` 目录时，只需运行最后一行并替换目录路径。

~~~powershell
$sha = 'b2bddf730a31e8a78ce315906f6400012e5af8452b0fcc85b1c5a4ae9ad34c02'
$cache = New-Item -ItemType Directory -Force -Path ./out/kernel
$layer = Join-Path $cache.FullName "sha256-$sha.tar.gz"
$auth = Invoke-RestMethod 'https://ghcr.io/token?service=ghcr.io&scope=repository:ranuts/document:pull'
Invoke-WebRequest -UseBasicParsing "https://ghcr.io/v2/ranuts/document/blobs/sha256:$sha" -Headers @{Authorization = "Bearer $($auth.token)"} -OutFile $layer
if ((Get-FileHash -LiteralPath $layer -Algorithm SHA256).Hash -ne $sha) { throw '编辑内核摘要不符' }
tar.exe -xzf $layer -C $cache.FullName public
if ($LASTEXITCODE) { throw '解压失败' }
node prepare-resources.cjs ./out/kernel/public
~~~

执行 `npm start` 会重新构建本机架构的编辑器并弹出文件选择框。请用文档副本测试，Ctrl+S 会写回所选文件。也可以传入副本的绝对路径。

~~~powershell
npm start
~~~

只生成 Windows x64 程序时执行下列命令。最后一行是可执行文件路径，可直接运行。若构建时指定了其他内核路径，`npm start` 仍会读取默认的 `resources/office.asar`。

~~~powershell
npm run build -- ./resources/office.asar x64
~~~

离线构建需要提前准备内核、工具链及两个锁文件对应的依赖缓存。安装时用 `npm ci --include=dev --ignore-scripts --offline`，并设置 `CARGO_NET_OFFLINE=true`。本地打开和保存文档无需连接代码仓库或在线记录服务。

### 构建目标

| 目标 | Rust target | 独立构建的最后一个参数 | 启动文件 |
| --- | --- | --- | --- |
| Windows x64 / x86 | x86_64-pc-windows-msvc / i686-pc-windows-msvc | x64 / ia32 | VaultOffice.exe |
| macOS Intel / Apple Silicon | x86_64-apple-darwin / aarch64-apple-darwin | x64 / arm64 | VaultOffice.app |
| Linux x64 / arm64 | x86_64-unknown-linux-gnu / aarch64-unknown-linux-gnu | x64 / arm64 | vault-office |

如果构建机器尚未安装目标，用 rustup target add 加上表中对应 target。构建目录中的 resources/office.asar 与 resources/component.json 必须和启动文件一起分发，在 macOS 上二者位于 Contents/Resources。打开可写副本后，保存会在独立的只读窗口核对导出，再检查原件身份和摘要，并原子替换。文件菜单可以继续打开其他文档。PDF、写保护或有多个硬链接的文件以只读方式打开。

## CryptoVault 组合包

在主仓库执行 npm run build-w:dev、npm run build-m:dev、npm run build-m-arm64:dev、npm run build-l:dev 或 npm run build-l-arm64:dev。正式构建使用相应的正式 profile 和签名身份。主程序与独立编辑器一同升级和回退，每次传出容器字节之前均验证安装组件。各平台按运行清单收录文件。Office 的字体和编辑脚本按资源无损压缩，在内存中按需读取。macOS 将已签名的编辑器放入主程序 Contents/Helpers/VaultOffice.app 后签名外层。Linux DEB 声明 WebKitGTK 4.1 运行时。

Windows 受管模式仅接受全机安装的 WebView2 Evergreen。缺少运行时时，随包的微软签名引导程序联网安装与系统匹配的版本。部署到干净的离线机器时，在联网构建机运行 `powershell -File cmd/prepare-office-webview2.ps1 -Arch ia32 -Offline`，从 `out/webview2-offline` 取目标 Windows 系统架构对应的微软离线安装器。在目标机先运行它（可加 `/silent /install`），再运行同一份精简安装包。64 位 Windows 使用 x64 运行时，包括安装 ia32 版 CryptoVault 时。[微软 WebView2 分发说明](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)

Windows 的 x64 和 ia32 安装包已包含 VaultOffice。官网的源码入口指向 [VaultOffice GitHub 仓库](https://github.com/cryptoVault007/vault-office)。发布人员在该仓库提供与随包版本对应的完整源码，核对步骤见 [SOURCE.md](SOURCE.md)。桌面端发布流程无需另行导出或上传编辑器 ZIP。

## 原机验收

从主仓库复制 public/templates/empty.docx、public/templates/empty.xlsx、cmd/fixtures/editable-shape.pptx 和 cmd/fixtures/two-color-pages.pdf 到临时目录。普通模式使用临时副本，受管模式使用独立测试容器并将四个文件导入。实际操作和预期结果如下。

| 操作 | 预期结果 |
| --- | --- |
| DOCX 输入“迁移验证”，保存、关闭、重开 | 正文保留中文，夜间主题仍为白纸 |
| XLSX 的 B2 输入“迁移验证”，C2 输入 =1+2，保存重开 | B2 文本一致，C2 保留公式并显示 3 |
| 在本地文件中修改文字，另存副本，再打开打印和 AI 面板 | 副本含修改，原件保持原内容，打印和 AI 均可从本地窗口打开 |
| 在可写容器中打开同一文件，检查文件菜单并尝试 Ctrl+Shift+S 和 Ctrl+P | 保存仍可用，另存为、下载、打印和 AI 没有可用入口 |
| 在 PPTX 文本框末尾键入 k | 标题提示未保存，选取消可继续编辑，保存重开后读到 VaultOffice keyboardk |
| 打开双页 PDF，翻到第二页后尝试保存 | 两页均能绘制，保存不可用，关闭前后 SHA-256 相同 |
| 普通窗口复制或粘贴，再在两个受管可写窗口间复制粘贴 | 普通模式使用系统剪贴板，受管模式只在获准窗口间共享内容，撤权后剪贴板失效 |
| 通过宿主打开三个文档，再依次点开已有文件 | 焦点落在原有窗口，严格卸载并只读重挂后仍能读到保存的内容 |
| 修改后关闭窗口，或在保存期间锁定宿主 | 关闭提供保存、放弃和取消；撤权后文档无法继续写回 |

在 macOS 原机使用下面的命令生成含本机 ad-hoc 签名的内部 DMG。先安装主程序、前端的 Node 依赖并准备本架构的 mpv 构建缓存，终端应使用与本机相同架构的 Node。安装版编辑器在 CryptoVault.app/Contents/Helpers/VaultOffice.app。

~~~sh
arch=$(node -p process.arch)
export CRYPTO_VAULT_OFFICE_RUNTIME_DIR="$(node cmd/build-vault-office-dev.cjs --arch "$arch" | tail -n 1)"
case "$arch" in
  x64) npm run build-m:dev ;;
  arm64) npm run build-m-arm64:dev ;;
esac
~~~

在 macOS 上运行以下命令，将 APP 和 SAMPLES 分别设为本次构建的绝对路径与样本目录。两个架构分别执行。Finder 的“打开方式”也应能交付对应文件。

~~~sh
file "$APP/Contents/MacOS/VaultOffice"
codesign --verify --deep --strict "$APP"
node scripts/office-delivery/native-open.cjs "$APP/Contents/MacOS/VaultOffice"
open -a "$APP" "$SAMPLES/editable-shape.pptx"
"$APP/Contents/MacOS/VaultOffice" "$SAMPLES/two-color-pages.pdf"
shasum -a 256 "$SAMPLES/two-color-pages.pdf"
~~~

在 Debian 或 Ubuntu 原机上构建内部 DEB 时，配置一对本地开发用组件验签密钥，将私钥保存在仓库外。下例的临时目录随终端退出清理。设置好主程序、前端依赖和本架构 mpv 构建环境后，在 CryptoVault 根目录执行。

~~~sh
umask 077
office_keys=$(mktemp -d)
trap 'rm -f -- "$office_keys/component.key" "$office_keys/component.pub"; rmdir -- "$office_keys"' EXIT
export CRYPTO_VAULT_COMPONENT_PRIVATE_KEY_FILE="$office_keys/component.key"
export CRYPTO_VAULT_COMPONENT_PUBLIC_KEY_FILE="$office_keys/component.pub"
openssl genpkey -algorithm ED25519 -out "$CRYPTO_VAULT_COMPONENT_PRIVATE_KEY_FILE"
openssl pkey -in "$CRYPTO_VAULT_COMPONENT_PRIVATE_KEY_FILE" -pubout -out "$CRYPTO_VAULT_COMPONENT_PUBLIC_KEY_FILE"
case "$(node -p process.arch)" in
  x64) npm run build-l:dev ;;
  arm64) npm run build-l-arm64:dev ;;
esac
~~~

对生成的 DEB 执行 `dpkg-deb -f "$DEB" Architecture Depends` 检查架构和 WebKitGTK、Zenity 依赖，执行 `sudo apt install "$DEB"` 安装本地包。DEB 设为包的绝对路径。安装后的独立编辑器位于 /opt/CryptoVault/resources/vault-office/vault-office。

在 Linux 上分别登录 X11 与 Wayland 桌面会话，设置 EDITOR 为实际 vault-office 启动文件路径。两个架构分别执行。每个会话检查文件管理器启动、两类剪贴板、Ctrl+S、窗口关闭，最后关闭宿主并确认编辑器进程退出。

~~~sh
echo "$XDG_SESSION_TYPE"
file "$EDITOR"
ldd "$EDITOR" | grep webkit
node scripts/office-delivery/native-open.cjs "$EDITOR"
"$EDITOR" "$SAMPLES/empty.docx" "$SAMPLES/editable-shape.pptx"
"$EDITOR" "$SAMPLES/two-color-pages.pdf"
sha256sum "$SAMPLES/two-color-pages.pdf"
~~~

原生验收脚本逐一等待 SDK 打开回执，再检查冻结、恢复与撤权退出。编辑保存、PDF 双页显示、宿主容器重挂以及文件管理器入口按上表在各原机核对。macOS 双架构与 Linux 双架构的 X11、Wayland 会话均待原机验证。

Windows 的构建体积、验收证据与保留项见 [ACCEPTANCE.md](ACCEPTANCE.md)。Windows 在主仓库执行 node scripts/verify-office-tauri.cjs x64 或 node scripts/verify-office-tauri.cjs ia32。后面可加 normal 或 managed，再加 docx、xlsx、pptx 或 pdf，只执行指定项。每项结果与原始证据保存在 out/office-tauri-results。协议帧、授权与持久化回执见 [PROTOCOL.md](PROTOCOL.md)。开发示例见 [managed-host.cjs](examples/managed-host.cjs)。
