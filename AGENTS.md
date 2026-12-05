逐级读取上一级提示词至最高层为止。

# aurabot-mod-mc-inject

Aurabot（DSH 的 QQ 插件 `dsh-aurabot-qq`）的「每轮记忆注入（MC）」模块，直接运行于 `modules/mc-inject/`，入口 `index.mjs`。改动前先读同目录 `README.md`，本文件记录不可踩的边界：

- **写侧群聊前缀按 `uid` 规范昵称归一**：`modules-data/mc-inject/uid-names.json`（由 `scripts/mc-uid-names.mjs` 每日更新）把群友马甲映射到规范昵称；回填 `/api/messages` 必须保留该归一逻辑，否则同一人换群名片会被 MC 拆成多个实体。
- **读侧检索前必须先过滤 QQ 媒体占位符**：`recall(query)` 调用 `/api/recall` 前先经 `cleanQuery` 剥离 `[图片]`/`[动画表情]`/`[表情]`/`[语音]`/`[文件]`/`[转发聊天记录]` 等占位符，再按 `minChars`（面板：**「太短的话不查」**）判空；否则纯带图消息会把私聊里讨论“图片”的旧运维记忆全拉进大群。
- **冲突提示口径与缓存位置**：注入正文头部文案已改为「记忆库检索仅为线索，与实证/当前聊天/人格卡等（详见骨架优先级啊）冲突时当场摊开提出，不得静默覆盖」（对齐 `personas/dafeiyu.md`）；旧的 `api.rule()`（曾写“冲突以聊天为准”）已于 `4ee0896` 删除，不要再往 `system/message` 加回冲突指令。
- **不在本模块注册同名 `recall_memory`**：`ext['mc-inject'].tool` 默认保持 `false`；合并召回工具（MC + 本地记忆）由 `modules/memory` 独占提供，两边同时注册会被宿主判重名丢弃。
