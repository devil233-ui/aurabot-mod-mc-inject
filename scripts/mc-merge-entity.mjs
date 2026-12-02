#!/usr/bin/env node
// mc-merge-entity.mjs — 把几个「同一个人」的星座并到一个主实体上。
//
// 用途：群聊里换昵称会让同一个人被建成多个实体（MC 是 1 对 1 设计，没有身份字段）。
// 做法：把败者实体的碎片链接、主属碎片、名字文本并入胜者，败者标 archived（数据留着可查）。
//
// 用法：
//   node mc-merge-entity.mjs --into 25 --from 61 --dry-run
//   node mc-merge-entity.mjs --into 25 --from 61
//
// 依赖：better-sqlite3（用 MC 自己的 node_modules），Node 18+

import { createRequire } from 'node:module'

const require = createRequire('/opt/memory-constellations/package.json')
require('dotenv').config({ path: '/opt/memory-constellations/.env' })
// database.js 用 process.env.DB_PATH || 'sanctuary.db'——不指定就会在 cwd 里新建一个空库
process.env.DB_PATH = process.env.DB_PATH || '/opt/memory-constellations/sanctuary.db'
const { initDatabase } = require('/opt/memory-constellations/database.js')

const argv = process.argv.slice(2)
const pick = (flag) => {
  const i = argv.indexOf(flag)
  return i >= 0 ? argv[i + 1] : null
}
const into = Number(pick('--into'))
const from = []
for (let i = 0; i < argv.length; i++) if (argv[i] === '--from' && argv[i + 1]) from.push(Number(argv[i + 1]))
const dryRun = argv.includes('--dry-run')

if (!into || from.length === 0) {
  console.error('用法：node mc-merge-entity.mjs --into <主实体id> --from <败者id> [--from ...] [--dry-run]')
  process.exit(2)
}

const db = initDatabase()
// memory_fragments 上有 FTS 触发器，UPDATE 时会调 splitCJK；自建连接必须自己补上
db.function('splitCJK', (t) => (t ? String(t).replace(/[一-鿿㐀-䶿豈-﫿]/g, ' $& ') : ''))

const parseAliases = (raw) => {
  try { const v = JSON.parse(raw || '[]'); return Array.isArray(v) ? v.map(String) : [] } catch { return [] }
}
const getEnt = db.prepare('SELECT id, name, aliases, status, fragment_count, overview FROM entity_profiles WHERE id = ?')

const winner = getEnt.get(into)
if (!winner) { console.error(`主实体 ${into} 不存在`); process.exit(1) }

const losers = from.map((id) => {
  const e = getEnt.get(id)
  if (!e) { console.error(`败者实体 ${id} 不存在`); process.exit(1) }
  return e
})

const snapshot = (label) => ({
  label,
  links: (id) => db.prepare('SELECT COUNT(*) n FROM fragment_entities WHERE entity_id = ?').get(id).n,
})
const countLinks = (id) => db.prepare('SELECT COUNT(*) n FROM fragment_entities WHERE entity_id = ?').get(id).n

console.log(`主实体 #${winner.id}「${winner.name}」 链接=${countLinks(winner.id)} 碎片数=${winner.fragment_count}`)
for (const l of losers) console.log(`败者 #${l.id}「${l.name}」 链接=${countLinks(l.id)} 碎片数=${l.fragment_count}`)

if (dryRun) {
  for (const l of losers) {
    const dup = db.prepare(`SELECT COUNT(*) n FROM fragment_entities a
      JOIN fragment_entities b ON a.fragment_id = b.fragment_id
      WHERE a.entity_id = ? AND b.entity_id = ?`).get(l.id, winner.id).n
    console.log(`  将搬 ${countLinks(l.id)} 条链接（其中 ${dup} 条主实体已有）`)
  }
  console.log('(dry-run，未改动)')
  process.exit(0)
}

// 备份：这台机器没装 sqlite3 CLI，用 better-sqlite3 的在线备份 API（一致性副本）
const Database = require('better-sqlite3')
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
const backupPath = `/root/Backup/sanctuary.db.pre-merge-${stamp}.db`
{
  const src = new Database(process.env.DB_PATH, { readonly: true })
  await src.backup(backupPath)
  src.close()
}
console.log('备份:', backupPath)

const tx = db.transaction(() => {
  const insertLink = db.prepare(`INSERT OR IGNORE INTO fragment_entities
    (fragment_id, entity_id, relation, confidence, classified_by, created_at)
    SELECT fragment_id, ?, relation, confidence, classified_by, created_at
    FROM fragment_entities WHERE entity_id = ?`)
  const delLinks = db.prepare('DELETE FROM fragment_entities WHERE entity_id = ?')
  const moveOwner = db.prepare('UPDATE memory_fragments SET entity_id = ?, entity = ? WHERE entity_id = ?')
  const renameText = db.prepare('UPDATE memory_fragments SET entity = ? WHERE entity = ?')
  const archive = db.prepare("UPDATE entity_profiles SET status = 'archived', updated_at = datetime('now') WHERE id = ?")
  const reCount = db.prepare('UPDATE entity_profiles SET fragment_count = (SELECT COUNT(*) FROM fragment_entities WHERE entity_id = ?), updated_at = datetime(\'now\') WHERE id = ?')
  const setAliases = db.prepare("UPDATE entity_profiles SET aliases = ?, updated_at = datetime('now') WHERE id = ?")

  const aliasSet = new Set(parseAliases(winner.aliases))
  aliasSet.add(winner.name)
  for (const l of losers) {
    insertLink.run(winner.id, l.id)
    const moved = moveOwner.run(winner.id, winner.name, l.id).changes
    const renamed = renameText.run(winner.name, l.name).changes
    delLinks.run(l.id)
    archive.run(l.id)
    reCount.run(l.id, l.id)
    aliasSet.add(l.name)
    for (const a of parseAliases(l.aliases)) aliasSet.add(a)
    console.log(`  #${l.id}「${l.name}」：搬链接、主属 ${moved} 行、文本改名 ${renamed} 行 → archived`)
  }
  setAliases.run(JSON.stringify([...aliasSet]), winner.id)
  reCount.run(winner.id, winner.id)
})

tx()

const after = getEnt.get(winner.id)
console.log(`\n完成。主实体 #${winner.id}「${after.name}」 链接=${countLinks(after.id)} 碎片数=${after.fragment_count}`)
console.log(`别名: ${parseAliases(after.aliases).join(' / ')}`)
for (const l of losers) {
  const e = getEnt.get(l.id)
  console.log(`败者 #${e.id}「${e.name}」 status=${e.status} 链接=${countLinks(e.id)} 碎片数=${e.fragment_count}`)
}
