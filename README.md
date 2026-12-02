# 时间预算 · ZCode 插件

让 ZCode 里的模型按任务量决定想多深、走多快。每轮对话注入时间预算，会话开始时注入节奏规则，专治 GLM-5.4 的"雷霆大思考"。

```text
zcode-time-budget/          ← 市场根目录（本地安装时粘贴这一层的路径）
├── LICENSE
├── marketplace.json
└── time-budget/            ← 插件源码
    ├── LICENSE
    ├── .zcode-plugin/plugin.json
    ├── README.md           详细说明：行为、配置、排障、已知限制
    ├── hooks/
    │   ├── hooks.json          五个 hook 事件的注册
    │   ├── run-hook.cmd        跨平台启动脚本，负责找到 Node 运行时
    │   ├── time-budget.mjs     主逻辑
    │   └── pace-rules.md       注入给模型的节奏规则
    ├── commands/time-budget-doctor.md  自检命令
    └── scripts/time-budget.test.mjs
```

## 安装

1. ZCode → **插件市场 → 添加 → 添加插件市场**，填 `ahao0150/zcode-time-budget`（仓库链接 `https://github.com/ahao0150/zcode-time-budget` 也可以），不用先下载。
2. **个人** → 找到"时间预算" → **安装**。
3. **新建任务**，随便发一句话，然后问："以 `[时间预算]` 开头的那句话是什么？"

已经下载或克隆了本仓库的话，第 1 步改成粘贴 `marketplace.json` 所在那一层的目录路径。

没装 Node 也能用：Windows 上会自动改用 ZCode 自带的运行时。

## 想指定时长

在消息里直接写"限时 20 分钟"。四档默认预算和每轮的提醒节点见[插件说明](time-budget/README.md)。

## 开发

```bash
node time-budget/scripts/time-budget.test.mjs --launcher
```

`--launcher` 会额外按 ZCode 的真实执行方式（cmd / sh / 无 Node 回退）走一遍启动脚本。

## 作者与许可

作者：ahao0150&zcode。基于 [MIT 许可证](LICENSE) 开源，可以自由使用、修改和分发。

## 已知限制

- 只在 Windows（ZCode 0.18.0）上实测过，macOS / Linux 的路径只在 Git Bash 上模拟验证过。
- 这是软约束，单次超长思考要靠降低思考强度档位来限制。
