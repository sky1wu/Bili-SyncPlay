# Documentation / 文档

This directory keeps project documentation that is useful after the first README pass.
本目录收纳 README 之外的项目文档，方便按主题查找。

## Development / 开发

- [Architecture overview](./architecture.md) / [架构概览](./architecture.zh-CN.md)
- [Development guide](./development.md) / [开发指南](./development.zh-CN.md)

## Design / 设计

- [Remote playback ownership replaces the fixed echo window](./design/remote-echo-ownership.md)
- [远端播放态归属标记取代固定回声窗](./design/remote-echo-ownership.zh-CN.md)
- 自动化实机测试：[需求规格](./design/automated-real-browser-testing-requirements.zh-CN.md)、
  [技术设计](./design/automated-real-browser-testing-design.zh-CN.md)与
  [实施任务](./design/automated-real-browser-testing-tasks.zh-CN.md)

## Operations / 运维

- [Release automation](./operations/release-automation.md) / [商店自动送审与低峰部署](./operations/release-automation.zh-CN.md)
- [Server deployment guide](./operations/deployment.md) / [服务器部署指南](./operations/deployment.zh-CN.md)
- [Multi-node deployment and global admin](./operations/multi-node.md) / [多节点部署与全局管理面](./operations/multi-node.zh-CN.md)
- [Multi-node operations runbook](./runbook/multi-node-operations.md) / [多节点运维 Runbook](./runbook/multi-node-operations.zh-CN.md)
- [Multi-node global admin migration](./operations/multi-node-global-admin-migration.md)
- [多节点全局管理面迁移说明](./operations/multi-node-global-admin-migration.zh-CN.md)

## Reference / 参考

- [Protocol reference](./reference/protocol.md) / [协议参考](./reference/protocol.zh-CN.md)
- [Runtime invariants](./reference/invariants.md) / [运行时不变量](./reference/invariants.zh-CN.md)
- [Security environment variables](./reference/security-env.md) / [安全相关环境变量](./reference/security-env.zh-CN.md)
- [Admin panel and API](./reference/admin-api.md) / [管理面板与 API](./reference/admin-api.zh-CN.md)

## Legal / 法务

- [Privacy policy](./legal/privacy.md)
- [隐私权政策](./legal/privacy.zh-CN.md)

## Root-Level References / 根目录入口

These files stay at the repository root because contribution tools, GitHub, or agents expect them there:
以下文件保留在仓库根目录，因为贡献工具、GitHub 或 agent 约定会从根目录读取：

- [README](../README.md) / [简体中文 README](../README.zh-CN.md)
- [CONTRIBUTING](../CONTRIBUTING.md)
- [AGENTS](../AGENTS.md)
- [CLAUDE](../CLAUDE.md)
- [HUMAN](../HUMAN.md)
