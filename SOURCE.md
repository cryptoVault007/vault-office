# 源码获取

从 [VaultOffice 公开仓库](https://github.com/cryptoVault007/vault-office) 下载源码，或执行以下命令。

```sh
git clone https://github.com/cryptoVault007/vault-office.git
cd vault-office
```

仓库包含编辑器源码、受管协议、示例宿主、测试、构建脚本和锁文件。独立构建不需要 CryptoVault 主程序或生产密钥。构建步骤见 [README](README.md#单独运行-vaultoffice)。

## 外部编辑内核

`resources/office.asar` 需另行准备。构建脚本使用 [ranuts/document 的固定修订](https://github.com/ranuts/document/tree/f671d5a4409056db6bba1e93620d1cd9c0726181) 对应的预构建资源层。[prepare-resources.cjs](prepare-resources.cjs) 校验版本、筛选资源并补入字体说明，[compact-kernel.cjs](compact-kernel.cjs) 负责打包时的精简和压缩。

本仓库不含内核二进制或编译全部内核组件所需的源码。内核的来源和许可声明见资源层中的 `public/NOTICE` 和 `public/LICENSE`。

## 核对版本

默认分支会随开发更新。核对具体构建时，请使用对应的提交或源码归档。运行 `node pack-source.js` 可在 `out/` 下生成 VaultOffice 源码归档及其 SHA-256 校验文件。
