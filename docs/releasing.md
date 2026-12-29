# 发布与回退

[English](releasing.en.md) · [返回首页](../README.md) · [更新记录](../CHANGELOG.md)

仓库保留 `private: true`。只有[发布工作流](../.github/workflows/release.yml)的构建目录会移除该标志并写入 `piChatChannel=stable`。普通推送、PR 和打标签都不会触发发布。此文档描述维护流程，不能据此判断 npm 包已上线。

## 预演

先按[聊天核心功能发布验收](p0.md)逐项记录 P0-01 至 P0-10 的验证结果。

在 GitHub Actions 选择 **Prepare Pi Chat release**，选定待检查的引用，保持 `publish` 关闭。工作流复用 CI，检查锁文件顶层版本及根包版本与 package.json 一致，在 Node.js 24 上构建带 npm-shrinkwrap.json 的压缩包，执行发布预演并在临时全局目录验证安装。下载 release-package 里的压缩包和 SHA256SUMS，在下载目录执行以下命令。

```sh
shasum -a 256 -c SHA256SUMS
tar -tf rex-pi-chat-*.tgz
```

核对包名、版本、依赖锁、可执行文件和文档。预演产物仅供检查，运行更新命令仍会访问 npm。

## 正式发布

1. 确认拥有 npm 包名 rex-pi-chat 的发布权限，已为目标仓库、工作流 release.yml 和环境 release 配置 npm Trusted Publishing。若首次发布尚未完成包名或身份配置，先保持预演模式。
2. 在 GitHub 为 release 环境配置审批和受保护的版本标签，限制谁能创建或移动标签。工作流不会自动配置这些仓库设置。
3. 同步更新 package.json 和 package-lock.json 版本，将 CHANGELOG.md 的未发布变更转为正式版本，审查并合并。使用新的稳定版标签 vX.Y.Z，不要移动已有标签。
4. 对同一个标签先预演。确认无误后手动以该标签运行发布工作流并开启 `publish`。工作流要求标签与 package.json 匹配，会重新构建，根据标签确定唯一压缩包名，逐字节比对该包的校验记录与 SHA256SUMS 并发布到 npm，随后创建带压缩包和校验文件的 GitHub Release。

## 恢复

- 若 npm 已发布而 GitHub Release 失败，从该次运行下载并校验原产物，单独补建 GitHub Release。不要重发同一 npm 版本。
- 稳定版用户需要回退时，先确认目标版本已发布，再运行 `npm install -g --ignore-scripts rex-pi-chat@X.Y.Z`。用 `pi-chat --version` 和 `pi-chat doctor` 验证。再次运行 `pi-chat update` 会回到 latest。
- 从安装脚本安装的版本仍跟随 main。源码目录和 npm link 入口不支持全局自更新。
