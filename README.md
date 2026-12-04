# Agent 自动化中台

基于DeepSeek团队 “Super-agent 设计探索：迈向更自主的 Agent 系统” 提出的理念和部分原型框架，实现自动发现事件转成任务并派发worker的自动作业控制平台，由 Agent 完成调查、开发、验证和审查，并通过看板处理提问、审批与交付。
目前仅用于个人自动解决bug（事件发现机制待扩展）。框架设计精简且合理，已预留好扩展位置可供自行扩展。

## 启动

需要 **Node.js 24+**。使用 Qoder 执行任务时，还需安装并配置 `qoderclicn`。

```sh
npm ci
./start.sh
```

打开 [本机看板](http://127.0.0.1:8765)。本机 API 无需登录或 Token，不设角色权限；`actorId` 仅用于操作审计。首次启动可以不提供配置，服务会创建本地数据库和运行目录；登记项目与 Agent 后即可处理任务。

## 配置

参考 [配置示例](config/platform.example.yaml) 创建 `config/local.yaml`，只保留需要的配置并填写实际值。

- `platform.projectGroups`：项目组、仓库、验证方式及自动 PR/MR 开关。
- `platform.agents`：Agent 启用状态与模型。
- `platform.budget`：并发与运行预算。
- `schedules`：定时扫描任务。
- `capabilities.qoderWrite`：是否允许 Qoder 在隔离工作区修改代码。

仓库 Token、Qoder PAT 和 其他登录凭据在看板「配置」页填写。`config/local.yaml`、凭据和运行数据不提交到 Git。修改运行配置后重启：

```sh
./start.sh --restart --build
```

代码写入和自动创建 PR/MR 需要显式启用，并通过对应的授权与执行检查。PR/MR 合并由人工操作。

## 常用命令

```sh
./start.sh --check      # 检查运行配置
npm run verify         # 类型检查与隔离环境测试
npm run build          # 构建服务和看板
```

## 文档

- [架构设计](文档/架构设计.md)
- [开发手册](文档/开发手册.md)：新增来源、Worker、审批或交付逻辑前阅读。
- [架构图](文档/架构图.html)
