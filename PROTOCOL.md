# VaultOffice 受管协议 v2

受管宿主为一次授权周期启动独立的 `VaultOffice.exe --managed`，使用子进程专属的二进制标准输入和标准输出。一个编辑器进程可包含多个独立沙箱窗口。通道内只传文档字节、不透明身份与版本、显示策略、保存和生命周期消息。宿主管理授权、源文件身份、持久化与软件身份校验。编辑器运行 [Rust 状态机](src-tauri/src/managed.rs)和 [Rust 帧编解码](src-tauri/src/wire.rs)。[JavaScript 通信模块](protocol.cjs)仅供公开示例宿主和测试使用，随源码归档交付。

## 运行独立示例

根据本包 README 构建自己的本地运行目录，在本包根目录执行以下命令，把参数替换为构建输出的可执行文件。样本固定为随示例提供的合成 DOCX。宿主在系统临时目录新建副本，打开前打印副本位置。可在窗口里修改第一段、按 Ctrl+S、关闭窗口，再用普通模式打开打印出的副本核对。Ctrl+C 会撤销本次文档访问。示例代码与样本均不进入运行目录。[示例宿主](examples/managed-host.cjs) · [固定合成样本](examples/sample.docx) · [独立构建](README.md)

```powershell
node examples/managed-host.cjs ".\out\VaultOffice-x64-示例目录\VaultOffice.exe"
```

示例只向开发者明确选择的本地构建发送合成文档。接入真实文档的宿主在传出首字节前须核对已批准的安装身份、可执行文件、加载依赖和资源清单，并将受管进程实例及通道绑定到当前授权周期；`READY.packaged`、PID 与 challenge 回显本身只说明本次启动与握手结果。

Windows 受管模式依赖系统安装的 WebView2 Evergreen。运行库由系统维护，包内 `component.json` 只记录最低版本。编辑器从全机安装目录选择运行库，离线核验微软签名和加载器返回的版本，再将运行库目录固定到当前进程。检测到针对本应用的用户级或计算机级覆盖策略时拒绝打开。不使用当前用户目录下的运行库。运行库缺失或不符合要求时，打开流程不下载运行库。

## 帧与传输

- `child_process.spawn` 采用 `stdio: ['pipe','pipe','ignore']`。标准输出仅承载协议，接收方按长度重组可拆分或合并的管道读取。前 8 字节为两个大端 uint32，分别为 JSON 元数据的 UTF-8 长度和二进制数据长度，之后依次是元数据和原始二进制。元数据上限 64 KiB，单块数据上限 256 KiB，`CHUNK` 和 `HOST_ICON` 可带非空二进制。未知类型或畸形帧可终止会话。
- 随机文档 ID、请求 ID、challenge、来源引用与版本须匹配 `^[A-Za-z0-9_-]{1,128}$`。一条连接内，文档 ID 只对应一份已登记文件，提交请求 ID 每次生成，基版与确认版本由宿主生成。
- `OPEN` 或 `SAVE` 声明文件字节数 `length`，接着发 `CHUNK{id,offset}`，最后发 `END{id}`。空 CSV 的打开和保存可声明零长度，随后直接发 `END{id}`。DOCX、XLSX、PPTX 的零长度打开和保存均被拒绝。首块偏移为 0，随后连续递增，累计字节必须等于声明长度。发送方逐帧等待发送回调，块间重查授权。接收方按本机内存和 Buffer 容量接收文件，随实际已到字节分配缓冲。PDF 还会检查前 1,024 字节内的文件头。编辑器同一时点最多接收八个文件传输。

## 消息

每帧的 JSON 对象必须带字符串字段 `type`。下表列出各方向的字段，问号表示可选。数值长度、偏移量和代次使用非负安全整数，保存代次必须大于上次持久化的代次。接收端拒绝非法 UTF-8、超长、截断、无归属或越界分块。格式错误时终止连接，不能跳过若干字节后重新猜测帧边界。

| 消息与方向 | 用途和确认 |
| --- | --- |
| 宿主 `PROFILE{path,digests}` → 随后 `HELLO{version:2,challenge,caps}` → 编辑器 `READY{version,challenge,pid,packaged,caps,kernelSha256}` | 临时目录在 `HELLO` 之前经管道交付，须与进程工作目录一致。命令行只保留 `--managed`。`digests` 的 `exe`、`kernel`、`component` 分别为宿主已核验的程序、内核和组件描述文件的 SHA-256 小写十六进制摘要。编辑器从锁定的文件句柄复核这三项。宿主校验协议、challenge、子进程 PID、打包标志、所需能力和 `READY.kernelSha256`。v2 必选能力为 `chunk`、`save`、`readonly-pdf`、`freeze`、`focus`、`revoke`、`activity`、`private-clipboard`、`save-receipts`。编辑器先核对宿主的 `save-receipts` 能力，双方握手成功后才传输文档。 |
| 编辑器 `BOOT_FAILED{code}` | 握手前失败时返回 `COMPONENT_INTEGRITY`、`WEBVIEW2_RUNTIME` 或 `WEBVIEW2_OVERRIDE`，宿主显示对应修复提示并终止本次打开，不发送文档。 |
| 宿主 `OPEN{id,version,fileName,readonly,watermark?,length}` 和内容 → 编辑器 `OPENED{id,readonly}` 或 `OPEN_FAILED{id,code,message?}` | `fileName` 仅显示名，支持 DOCX、XLSX、PPTX、CSV、PDF。可选水印仅有 `user` 和 `device` 显示文字。CSV 遵循宿主只读标记，PDF 永久只读。成功回执等待内核内容就绪并应用保护，PDF 另检查已解析页数和实际画布绘制。文档校验失败时，`INVALID_DOCUMENT` 可附带具体原因。 |
| 宿主 `OPEN{id,version,fileName,readonly:true,convertPdf:true,length}` 和内容 → 编辑器 `PDF_RESULT{id,length,sha256}` 和内容或 `OPEN_FAILED{id,code}` | 可选能力 `convert-pdf` 仅用于单独的一次性连接。双方协商后才发送 DOCX、XLSX 或 PPTX。编辑器隐藏窗口排版，使用同一请求 id 返回 PDF 的小写十六进制 SHA-256 和连续的 `CHUNK`、`END` 帧。此模式不发 `OPENED` 或 `SAVE`，不允许聚焦、打印、剪贴板及另存为。宿主校验结果，结束或取消时发送 `REVOKE`。 |
| 宿主 `FOCUS{id}` / `FOCUS_QUERY{id}` → 编辑器 `FOCUS_STATE{id,focused}` | 恢复并聚焦原有窗口，或查询当前焦点。窗口获得焦点时向宿主校验当前文档的读取授权。 |
| 编辑器 `STATE{document,dirty,saving,focused,generation}`、`ACTIVITY{document}` | STATE 描述窗口状态；ACTIVITY 只在获准的前台可操作窗口收到输入时发送，每秒至多一次。不发送键值、选区或鼠标坐标。 |
| 编辑器 `SAVE{id,document,base,generation,length,sha256}` 和内容 → 宿主 `COMMITTED{id,document,version,generation}` 或 `REJECTED{id,document,code}` | 宿主绑定当前文档、基版和本次导出代次，在最终写入准入前复核授权和文件身份。只有成功持久化后才确认新版本。失败保留已授权窗口的未保存状态。若传输结果未知，禁止静默重试覆盖。 |
| 宿主 `FLUSH{id,document,freeze}` → 编辑器 `FLUSHED{id,document,version,generation,dirty,ok,code?}` | 相同文档串行处理。`freeze:true` 先停输入、等待在途保存并核验剩余修改；`freeze:false` 用于预保存。宿主只接受匹配本请求、文档、最新持久化代次和版本的 clean 回执。 |
| 宿主 `PREPARE_CLOSE{id,document?,intent}` → 编辑器 `CLOSED{document,id?,reason}`、`PREPARED{id}` 或 `CANCEL{id}` | `intent:'close'` 对修改中的窗口提供保存、放弃、取消。正常关窗的 reason 为 closed，访问被撤销为 revoked，已打开的渲染器或内核异常为 interrupted。可写文档意外中断后，宿主保留未确认状态，重新打开核对后才允许更新。缺少正常关闭证据时按中断处理。`intent:'update'` 冻结并等待保存，成功则保留原窗。宿主发 `RESUME{}` 解除显式冻结。 |
| 编辑器 `CHECK_ACCESS{id,document,operation,source?}` → 宿主 `ACCESS_RESULT{id,allowed,source?,until?}` | `focus` 检查读取权限。剪贴板 `write` 为一次复制分配来源引用和到期时间（Unix 毫秒）；`peek/read/local` 带引用复核来源和目标访问。用户主动从外部粘贴使用 `external`，只检查可编辑目标。文本、图片和 SDK 内部剪贴板数据留在编辑器。 |
| 宿主 `APPEARANCE{theme}` | 只接受 `light`、`dark`、`system`。 |
| 宿主 `HOST_ICON{}` 和 PNG 字节 | 双方声明可选能力 `host-icon` 后，宿主可在首次 `OPEN` 前发送一次图标。图像须为边长不超过 1024 像素的正方形 PNG，单帧上限 256 KiB。本次连接的文档窗口使用该图标，未提供时使用编辑器自带图标。 |
| 宿主 `PING{}` → 编辑器 `PONG{}` | 心跳只观察连接存活，不作用户活动。示例每两秒发送一次。 |
| 宿主 `REVOKE{document?}` / `EXIT{}` → 编辑器 `REVOKED{document?}` | 立即阻断本次文档或全部文档访问，清除私有剪贴板、待接收字节与未确认操作，遮蔽并销毁对应窗口。普通关闭的保存确认不适用于撤权。 |

### 超时、拒绝与互通测试

宿主等待握手 15 秒，握手成功后每 2 秒发送心跳。双方超过 15 秒未收到对方心跳即断开。宿主从发送 `OPEN` 开始等待打开回执，XLSX 为 300 秒，其余格式为 90 秒。编辑器等待 `ACCESS_RESULT` 最多 3 秒，超时拒绝本次操作。发送完整保存请求后，编辑器等待 5 秒，未收到回执时只重传一次，再等待 22 秒。回执丢失、格式错误或无法匹配时将本次写入标记为未确认。

| 保存拒绝码 | 处理 |
| --- | --- |
| `access-or-version` | 权限、基版或保存代次不符，停止本次写入 |
| `empty-office` | 空内容只允许已登记且可写的 CSV |
| `request-mismatch` | 摘要错误或同一请求号的参数或内容发生变化，拒绝写入 |
| `save-failed` | 写入失败且能确认未提交，保留修改 |
| `UNCONFIRMED` | 结果无法证明或历史回执已淘汰，停止自动保存并重新打开核对 |

[合成样本](examples/protocol-v2.json)中 `valid` 的 `hex` 含完整帧，`meta` 为期望对象，`dataHex` 为二进制载荷。空 CSV 保存的 `committed` 与 `rejected` 是两个独立预期结果。`invalid` 的 `error` 表示错误类别。运行 `node --test examples/protocol-v2.test.cjs` 与 `cargo test --locked --manifest-path src-tauri/Cargo.toml public_` 分别核对示例宿主和编辑器。正式编辑器不加载测试文件。

### 锁定与自动保存

手动锁定、空闲锁定、系统锁屏和休眠共用宿主的锁定保存流程。授权仍有效时，宿主拒绝新的打开，同时向各可写文档发送带冻结标记的 `FLUSH`。编辑器立即停止输入，等待在途保存，必要时再次保存导出期间收到的修改。无修改的文档只确认状态。只读文档和 PDF 不导出。宿主逐份核对 `FLUSHED` 的请求、文档、版本、代次和保存状态，再撤权并关闭窗口。授权结束后不再接受新写入。

所有文档共用 30 秒时限，休眠时缩短至 1.5 秒。未确认保存的文档在解锁后提示，保存失败或超时不阻止锁定。用户可以在手动锁定保存期间取消，若没有其他冻结原因，宿主发送 `RESUME`。自动锁定优先，不能取消。编辑器收到系统锁屏或休眠通知时等待宿主处理，收到撤权、连接断开或心跳超时才结束会话。

可写受管文档在停止输入 30 秒后触发自动保存，持续编辑时最长 5 分钟触发一次。各窗口分别计时，复用普通 `SAVE` 和持久化回执。处于冻结、关闭、保存中或上次写入结果未知的文档暂停自动保存。连续失败只提示一次，成功保存后恢复提示。

宿主应在通知撤权前先废止对应绑定，不再准入新的持久化操作；进入最终写入边界的操作按宿主存储的一致性约定收尾。编辑器遇到 EOF、断连或心跳超过 15 秒时结束受管会话。最后一窗关闭后，尚有效的同一授权周期私有剪贴板最多保留至两分钟期限；到期或撤权即清除并退出。宿主始终核验每次访问，不能用未到达的撤权回执延长权限。

### 保存重传

具备 `save-receipts` 能力的编辑器在一个连接内用 `s1`、`s2` 等严格递增的十进制序号作为新 SAVE 的 id。头部携带同一导出缓冲区的 SHA-256 小写十六进制值。相同 id 的重传沿用原文档、基准版本、代次、长度和摘要，重新顺序发送完整帧流。同一 id 的两份正文不能交错。接收方按实际收到的字节核对摘要，持久化在途时共享同一任务，之后重放原回执；不同内容或身份会被拒绝。宿主缓存最近 64 份已完成结果并记录最高序号。旧结果已淘汰时返回 UNCONFIRMED，重新打开文档核对。撤权、关闭和断连会终止可用性。宿主最多等待本次 FLUSH 30 秒。到时仍在独立重开或写入，宿主拒绝本次关闭或安装。迟到的 FLUSHED 不能重新批准已经取消的操作；仍获授权的普通保存可以完成，撤权会销毁文档和校验窗口。新旧构建须成对更新并通过双向能力协商。
