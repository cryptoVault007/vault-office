# VaultOffice 构建与归档

## 当前范围

当前仓库可结合外部开发内核构建独立编辑器。具体步骤见 [README](README.md#单独运行-vaultoffice) 和 [源码范围](SOURCE.md)。`node pack-source.js` 生成的未压缩 TAR 只包括本项目维护的文件，适合开发复核。

已固定六份上游源码归档。在 Windows 上实测从源码生成了 Word、表格、演示的六个 SDK 脚本、网页 API 和四个编辑器的主脚本。Linux 离线构建工程尚待实机验证。工具镜像、递归依赖及离线编辑补丁仍缺，完整内核、PDF 权限和文档往返均未验收。预构建资源层与第三方发行版不能作为重建结果。

## Linux 内核准备与离线构建

联网准备机安装 Node.js 和 curl，运行 `node kernel/sources.cjs --fetch`。脚本依据 [来源锁](kernel/sources.lock.json) 下载固定提交到 `kernel/upstream/<名称>.tar.gz`，先核对 SHA-256 再接收。已有归档只校验，摘要变化时重新核对 Git 树和归档差异。只做本地核对可运行 `node kernel/sources.cjs --verify`。离线源码包必须携带这六份归档。归档保持原字节，含上游自带的测试和 vendor 文件，分发前仍需逐项审查。

[构建入口](kernel/build.cjs) 从已核对的 [CryptPad Dockerfile](https://github.com/cryptpad/onlyoffice-x2t-wasm/blob/17bd0351dd86be42e98382086938e18969a4e7ab/Dockerfile) 中提取库编译和链接命令，移除联网、测试镜像和共享缓存挂载，将编译命令插入[离线模板](kernel/patches/Dockerfile.offline)。[编译脚本](kernel/patches/compile.sh) 删除页面内附的 SDK 和网页发行目录，仅保留两个可编辑的转换器桥接脚本。重新构建转换器、字体、压缩、拼写、哈希和 PDF 引擎，再编译 SDK、网页和页面。页面按上游规则将新编译的 WASM 转为 gzip，保留运行时请求的 `x2t.wasm.br` 路径。

在联网 Linux x64 主机上使用 Docker Engine 的 default 构建器，执行下列命令。请在独立工作目录运行，准备过程会更新该目录中的依赖归档及工具镜像记录。Ubuntu 22.04 和 Node 24.23.0 的 Linux AMD64 清单已按实际摘要固定在 [images.lock.json](kernel/dependencies/images.lock.json)。准备入口创建仅在本机使用的工具镜像，导出两个依赖归档，不会推送镜像。此准备流程仍待 Linux 实机验证。

```sh
node kernel/prepare.cjs --prepare
node kernel/sources.cjs --verify
tar -tzf kernel/dependencies/js-cache.tar.gz
tar -tzf kernel/dependencies/x2t-sources.tar.gz
```

审查归档及递归依赖的来源、固定版本和逐文件 SHA-256，不能包含凭据、个人缓存和现成编辑器成品。

| 所需文件 | 准备内容 |
| --- | --- |
| `kernel/dependencies/toolchain.lock.json` | [工具镜像](kernel/patches/Dockerfile.tools) 的本机内容 ID。提供 Qt 6、qmake、Emscripten 4.0.11、ICU 端口缓存、Node、npm、pnpm 11.4.0、Java 和 Python。跨机时使用准备命令输出的 docker save 指令，在离线机使用 docker load -i out/kernel/toolchain.tar。离线入口重新比对镜像 ID。 |
| `kernel/dependencies/x2t-sources.tar.gz` | 根目录 `boost/` 放 Boost 1.84.0 含递归子模块，`openssl/` 放 OpenSSL_1_1_1f，`repos/` 放[固定的 17 个依赖仓库](kernel/dependencies/repos.lock)的浅克隆。离线脚本将上游 Git 请求改为从这些本地仓库读取。禁止预编译库及 WASM。 |
| `kernel/dependencies/js-cache.tar.gz` | 以 Linux 目标环境从空缓存按 SDK 的 npm-shrinkwrap.json、网页的 package-lock.json 执行 npm ci --ignore-scripts，按页面的 pnpm-lock.yaml 执行 pnpm install --frozen-lockfile --ignore-scripts。归档根目录 `npm/` 放 npm 缓存，`pnpm/` 放 pnpm store，`bin/` 放核对过的 Linux 图像工具 optipng、jpegtran、gifsicle。 |
| `kernel/patches/editor.patch` | 以 /src 下的 sdkjs、web-apps、document 和 x2t 为根的 Git 补丁。须实际复现并修复离线初始化、worker、权限和保存，保留 PDF 只读和禁止复制断言。 |
| `kernel/dependencies/inputs.lock.json` | 补丁与依赖都已备齐并审查后运行 `node kernel/prepare.cjs --lock`，将上面四项完整仓库相对路径分别映射到 SHA-256 小写十六进制摘要。已有锁文件时拒绝覆盖。 |

在无旧输出、无网络的 Linux 主机运行 `node kernel/build.cjs --offline`，保存编译日志。将生成的 `out/kernel/public/` 和相邻的 `public.json` 一起转到同版本 Windows 源码根目录。`build-identity.json` 绑定六份源码提交、依赖、补丁和构建脚本摘要，以及除身份文件自身外的输出摘要。独立环境还需复建并核对差异和所有程序模块的来源。

### SDK 编译选项

SDK 使用 Closure Compiler 的 `--level=SIMPLE`。页面和桌面适配层直接访问跨脚本属性。默认 ADVANCED 会改写这些属性名，在隔离测试中导致表格兼容性和求解器初始化时找不到 `getFormulasInfo`。仅替换两份表格 SDK 的对照测试中，SIMPLE 通过了 21 项。该测试沿用开发内核中的其他资源，只验证表格适配。SIMPLE 不会生成缺少的离线加载和保存实现。

## Windows 编辑器

使用 Node.js 22、Rust 稳定工具链、MSVC C++ 桌面开发组件和 WebView2 Evergreen。联网准备机需安装两个 Rust 目标，执行 `npm ci --include=dev --ignore-scripts` 及 `cargo fetch --locked --manifest-path src-tauri/Cargo.toml`。将缓存、工具链、源码和按上节核对的 public 目录一并转入隔离环境。

```powershell
$env:CARGO_NET_OFFLINE = 'true'
npm ci --offline --include=dev --ignore-scripts
node --test "office/*.test.cjs" "examples/*.test.cjs" "kernel/*.test.cjs"
cargo test --locked --manifest-path src-tauri/Cargo.toml
node prepare-resources.cjs --source-build
npm run build -- ./resources/office.asar x64 --source-build
npm run build -- ./resources/office.asar ia32 --source-build
```

`out/kernel/prepared.json` 保存裁剪前后的文件清单和输入 ASAR 摘要。正式构建回读压缩后的每项逻辑内容，并在 `out/kernel/<清单摘要>.json` 存放按路径排序的文件摘要表。component.json 的 kernelBuild 记录构建模式、身份文件摘要、压缩前 ASAR 摘要和该清单摘要。开发构建只标记 development。摘要用于比对，正式放行仍需外部核准记录和签名。

分别启动构建输出的 VaultOffice.exe，用合成文档完成本地编辑、保存和重开。再按 [协议示例](PROTOCOL.md#运行独立示例) 核对私有通道和撤权。禁止使用真实容器、生产密钥及用户文件。Windows 受管模式使用全机 WebView2。

## 正式归档

执行 `node pack-source.js --inventory` 可在 `out/release-inventory.json` 生成待审清单。命令仅扫描显式登记的输入，`missing` 非空时返回失败。先补齐缺项，再复查实际依赖及授权。它不会创建或覆盖正式审核表。

在构建前的干净、已审查工作区生成外部审核表 `kernel/release-files.json`。表中 `version` 与 package.json 一致，`files` 从仓库相对路径映射到 SHA-256 小写十六进制值。核对所有已跟踪、未跟踪与忽略的构建输入。显式列出 build.cjs 的两个清单及完整的上游、依赖和补丁树。审核表和本机输出目录不收入包。不得将私有工程、账号、密钥或文档附入。

```sh
node pack-source.js --release
node pack-source.js --verify-release out/release/VaultOffice-0.1.1-source.tar.gz
```

实际文件名使用本批 package.json 的版本。输出包括归档、同名追加 `.sha256` 的归档校验值和追加 `.files.json` 的逐文件清单。签名前先使用受信版本的验证命令回读，校验所引用的清单和整个归档摘要与已批准的发行记录一致。只有同时通过摘要校验和独立重建的版本才能用于正式交付。
