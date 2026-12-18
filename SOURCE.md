# 源码获取

从 [VaultOffice 公开仓库](https://github.com/cryptoVault007/vault-office) 下载源码，或执行以下命令。

```sh
git clone https://github.com/cryptoVault007/vault-office.git
cd vault-office
```

仓库包含编辑器源码、受管协议、示例宿主、测试、构建脚本和锁文件。独立构建不需要 CryptoVault 主程序或生产密钥。构建步骤见 [README](README.md#单独运行-vaultoffice)。

## 外部编辑内核

`resources/office.asar` 需另行准备。开发时可使用 [ranuts/document 的固定修订](https://github.com/ranuts/document/tree/f671d5a4409056db6bba1e93620d1cd9c0726181) 对应的预构建资源层。正式构建须按 [BUILD.md](BUILD.md) 从对应源码重建内核并复核离线构建输入。

Git 工作树不含内核二进制和完整的外部依赖归档。内核的来源和许可声明见资源层中的 `public/NOTICE` 和 `public/LICENSE`。

## 核对版本

默认分支会随开发更新。请按 CryptoVault 安装目录中 `resources/office-notices/SOURCE.md` 记录的版本、归档名及 SHA-256，在上述 GitHub 仓库中核对该版本完整源码。发布人员可将 `node pack-source.js --release` 生成的已核验完整源码作为对应 GitHub Release 的附件。普通的 `node pack-source.js` 仅生成开发快照。
