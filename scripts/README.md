# scripts

MC 侧的两个运维脚本。它们不进 MC 上游仓库，只服务于本部署。

| 脚本 | 用途 |
|---|---|
| `mc-uid-names.mjs` | 生成群聊身份映射 `modules-data/mc-inject/uid-names.json`：扫 chatlog 收 uid→昵称，再问 onebot 取 QQ 昵称，反推规范名。由 `mc-uid-names.timer` 每天 04:00 跑一次。 |
| `mc-merge-entity.mjs` | 合并重复星座（`--into <主> --from <败者…> [--dry-run]`）：搬链接、改主属、并别名、败者置 archived、重算计数，改前自动在线备份。 |

`/root/DSH/bin/` 下两个同名文件都是指向这里的符号链接，改源头只改这一份。

## 两个必踩的坑

1. `mc-merge-entity.mjs` 必须在 require `database.js` **之前**设 `process.env.DB_PATH='/opt/memory-constellations/sanctuary.db'`——`database.js:59` 是 `process.env.DB_PATH || 'sanctuary.db'`，否则会在当前目录建一个空库。
2. 自建 sqlite 连接要给 `splitCJK` 注册回调用 `db.function('splitCJK', t => t.replace(/[一-鿿㐀-䶿豈-﫿]/g, ' $& '))`，否则 UPDATE `memory_fragments` 会触发 FTS 触发器报 `no such function: splitCJK`。
