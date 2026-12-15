# VaultOffice Tauri 2 交付与验收

本文记录历史开发版的本地验收结果。`../out/` 下的路径指向当时的内部构建产物和测试记录，公开源码仓库不包含这些文件。

独立编辑器使用系统 WebView。Windows x64 精简验收包基于 4.1.2 比对，NSIS 从 572.11 MiB 降至 294.24 MiB，应用目录从 894.46 MiB 降至 681.74 MiB，独立 ZIP 从 171.21 MiB 降至 145.90 MiB。应用目录按 NSIS 内层文件总长统计，并与实际解包目录核对。四种格式各打开一次。正式发布保持停止。[体积及包内清单](../out/lean-verification/windows-size-report.json) · [内核逐文件核对](../out/lean-verification/kernel-comparison.json) · [文档打开记录](../out/lean-verification/windows-open-check.txt)

以下为 CryptoVault 4.1.1 内部开发版、编辑器 0.1.0-dev.2 和受管管道协议 v2 的历史迁移验收。独立启动时请保留同目录下的 resources 文件夹。

| Windows 目标 | 独立启动 | CryptoVault NSIS | 安装包下载体积 | 编辑器解包体积 | 原 Electron 编辑器解包体积 |
| --- | --- | --- | ---: | ---: | ---: |
| x64 | [VaultOffice.exe](../out/vault-office-dev/VaultOffice-x64-QkFxg6/VaultOffice.exe) | [4.1.1 x64 安装包](../out/development-internal/win32/x64/4.1.1/CryptoVault-win-4.1.1-x64-dev-internal.exe) | 540.62 MiB | 367.10 MiB | 666.60 MiB |
| ia32，WOW64 | [VaultOffice.exe](../out/vault-office-dev/VaultOffice-ia32-D5yfCp/VaultOffice.exe) | [4.1.1 ia32 安装包](../out/development-internal/win32/ia32/4.1.1/CryptoVault-win-4.1.1-ia32-dev-internal.exe) | 753.76 MiB | 365.06 MiB | 638.49 MiB |

编辑器解包体积包括可执行文件、组件清单和 373,932,216 字节的 office.asar。与本机原 Electron 独立发行目录相比，分别减少 299.50 MiB 和 273.43 MiB。x64 安装包内置微软签名的 x64 Evergreen 安装器，ia32 包内置 x86 和 x64 两份，以便在 32 位 Windows 和 WOW64 上选用对应系统运行时。已从两个最终 NSIS 中实际提取并比对离线运行时字节，核对宿主及组件签名、源码快照和许可材料，并由解出的 VaultOffice 打开 DOCX、冻结并撤权退出。两个安装包使用内部 Ed25519 组件签名，未使用正式发布者的 Authenticode 证书。[x64 安装包检查](../out/development-internal/win32/x64/4.1.1/nsis-content.json) · [ia32 安装包检查](../out/development-internal/win32/ia32/4.1.1/nsis-content.json)

## 文档验收

Windows 10.0.26200，WebView2 158.0.4370.61。普通模式保存后读取原磁盘路径，受管模式通过 CryptoVault 的 VFS 严格卸载、只读重挂并读取。表中每一格均链接到依赖清单、原始执行记录及文件摘要。

| 文档与实际核对项 | x64 普通 | x64 受管 | WOW64 普通 | WOW64 受管 |
| --- | --- | --- | --- | --- |
| DOCX 输入中文并核对保存正文 | [通过](../out/office-tauri-results/x64-normal-docx.json) | [通过](../out/office-tauri-results/x64-managed-docx.json) | [通过](../out/office-tauri-results/ia32-normal-docx.json) | [通过](../out/office-tauri-results/ia32-managed-docx.json) |
| XLSX 核对 B2 文本、C2 公式 1+2 和缓存值 3 | [通过](../out/office-tauri-results/x64-normal-xlsx.json) | [通过](../out/office-tauri-results/x64-managed-xlsx.json) | [通过](../out/office-tauri-results/ia32-normal-xlsx.json) | [通过](../out/office-tauri-results/ia32-managed-xlsx.json) |
| PPTX 在有焦点的文本框接收受信键盘事件，出现未保存提示并回读新文字 | [通过](../out/office-tauri-results/x64-normal-pptx.json) | [通过](../out/office-tauri-results/x64-managed-pptx.json) | [通过](../out/office-tauri-results/ia32-normal-pptx.json) | [通过](../out/office-tauri-results/ia32-managed-pptx.json) |
| PDF 实际绘制第一页红色、第二页蓝色，保存被拒绝，摘要一致 | [通过](../out/office-tauri-results/x64-normal-pdf.json) | [通过](../out/office-tauri-results/x64-managed-pdf.json) | [通过](../out/office-tauri-results/ia32-normal-pdf.json) | [通过](../out/office-tauri-results/ia32-managed-pdf.json) |

WOW64 下的编辑器与验收用 CryptoVault 宿主均为 ia32，本机实际启动的 msedgewebview2.exe 为 x64。x2t WASM 响应为 application/wasm，实测模块 42,111,200 字节、31 个导出，文档往返回读成功。[x2t 记录](../out/office-tauri-results/x2t-ia32.json)

## 窗口、容器与安装

- 三个文档窗口轮流聚焦并查询每窗焦点。只有获准的当前窗口能读写私有剪贴板，撤权后旧内容失效。已验证冻结、恢复、渲染进程异常关闭通知和管道 EOF 后退出。[x64](../out/office-tauri-results/x64-lifecycle.json) · [WOW64](../out/office-tauri-results/ia32-lifecycle.json)
- 向普通 PPTX 提交损坏的导出内容，原件摘要保持一致。受管 DOCX 的首个持久化回执被测试宿主丢弃，重传共收到两个回执，VFS 只写一次。受管 PDF 未产生写入。对应记录见上表。
- 中断已打开可写文档的测试子进程后，宿主要求重新打开核对。重开容器中的同一文档后可继续操作。通过 Electron 锁屏事件与投递到专属测试窗口的 Win32 会话锁定通知验证撤权，三个临时配置目录均已回收，系统桌面未被实际锁定。[x64](../out/office-tauri-results/x64-managed-recovery.json) · [WOW64](../out/office-tauri-results/ia32-managed-recovery.json)
- 实际打开原生关窗确认框，选择取消后编辑状态保留，选择放弃后窗口退出，磁盘原件摘要一致。[x64](../out/office-tauri-results/x64-normal-confirm-close.json) · [WOW64](../out/office-tauri-results/ia32-normal-confirm-close.json)
- 在已有 WebView2 的 Windows 账户中，使用隔离安装标识执行真实 NSIS 安装、升级及回退。0.9.1 内置 Office 组合包创建容器，0.9.2 Tauri 组合包读取并修改同一容器。直接降级被拒绝，卸载新版再装回旧版后，以只读方式核对容器身份和内容。最终 4.1.1 产品包另做逐包验签、内容与启动核对。[x64 安装记录](../out/office-windows-install-x64-v4cSky/result.json) · [WOW64 安装记录](../out/office-windows-install-ia32-exmIRR/result.json)

## 续跑与待验项

Windows 结果保留原始执行时的 EXE 摘要和证据位置。最后一轮补充了 Linux 和 macOS 专用代码，两个 Windows 目标的 Cargo 依赖树相同。对比 rustc 实际展开结果后，Windows 侧差异为同一函数的导入别名、路径变量作用域和注释。文档与生命周期用例沿用原实测记录，最终二进制已另测原生关窗和安装包提取启动。再次执行两种架构的验证入口，16 个文档用例均命中已有有效证据。[x64 等价核对](../out/office-tauri-results/compiler-evidence/x64-acceptance.json) · [WOW64 等价核对](../out/office-tauri-results/compiler-evidence/ia32-acceptance.json)

从主仓库运行以下命令。指定架构和用例即可单项重测，有效 PASS 会跳过。

~~~sh
node scripts/verify-office-tauri.cjs x64
node scripts/verify-office-tauri.cjs ia32 managed xlsx
node scripts/verify-office-tauri.cjs x64 normal confirm-close
node scripts/verify-office-tauri.cjs ia32 managed recovery
node scripts/verify-office-tauri-windows.cjs x64
~~~

| 待验条件 | 状态与验收方式 |
| --- | --- |
| 无 WebView2 的干净 Windows 断网首装 | 按本次约定保留待验。在没有预装 WebView2 的独立 Windows 上断网，先运行与系统架构对应的微软 Evergreen 离线安装器，再运行精简 NSIS，记录安装结果并打开测试文档。 |
| macOS Intel、Apple Silicon | 待原机验证。已在 Windows 对两种架构模拟核对 Helpers 布局、构建清单、组件验签及源码材料。原机需要验证 WKWebView、Finder、签名和 DMG。 |
| Linux x64、arm64 | 待原机验证。已模拟核对 DEB 布局及架构。Windows 上对 Linux x64 做了无原生链接的 Rust 类型检查，实际 DEB、WebKitGTK、X11、Wayland、剪贴板及系统会话锁定仍须在目标桌面测试。 |

原机构建命令、四种样本、普通和受管模式操作步骤见 [README.md](README.md)。
