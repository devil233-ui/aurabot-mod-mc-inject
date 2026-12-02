#!/usr/bin/env node
// mc-uid-names.mjs — 把「账号 uid → 规范昵称」的映射算出来，供 mc-inject 回填时使用。
//
// 背景：MC 是 1 对 1 的设计，入库接口没有身份字段，群聊只能靠正文「昵称：」前缀认人。
// 同一个人在不同群换昵称 → 被拆成多个实体。本地适配：回填时把前缀换成「规范昵称」，
// 规范昵称取自已有实体（该 uid 用过的昵称里，命中某个实体 name/aliases 且碎片最多的那个）。
//
// 用法：
//   node mc-uid-names.mjs            # 生成映射（写 modules-data/mc-inject/uid-names.json）
//   node mc-uid-names.mjs --dry-run  # 只打印报告
//
// 依赖：Node 22+（node:sqlite），无第三方包。

import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const CHATLOG_DIR = process.env.AURA_CHATLOG || '/root/.dsh/plugins-data/aurabot/chatlog'
const MC_DB = process.env.MC_DB || '/opt/memory-constellations/sanctuary.db'
const OUT = process.env.UID_NAMES_OUT || '/root/.dsh/plugins-data/aurabot/modules-data/mc-inject/uid-names.json'
const AURA_CONFIG = process.env.AURA_CONFIG || '/root/.dsh/plugins-data/aurabot/config.json'
const dryRun = process.argv.includes('--dry-run')

// ── 0. onebot 端点：规范名以 QQ 昵称（nick）为准 ──────────────────────
// 为什么不用 who：who 是「本群显示名」，既可能是群名片（card）也可能是好友备注（remark），
// 同一个人换群就变。nick 才是账号自己的 QQ 昵称，跨群稳定。
let onebot = { url: '', token: '' }
try {
  const cfg = JSON.parse(readFileSync(AURA_CONFIG, 'utf8'))
  const s = cfg.snowluma || {}
  onebot = { url: String(s.httpUrl || ''), token: String(s.httpToken || '') }
} catch { /* 配置缺失则只用回落路径 */ }
if (process.env.ONEBOT_HTTP_URL) onebot.url = process.env.ONEBOT_HTTP_URL
if (process.env.ONEBOT_TOKEN) onebot.token = process.env.ONEBOT_TOKEN

async function fetchQQNick(uid) {
  if (!onebot.url) return null
  try {
    const r = await fetch(`${onebot.url}/get_stranger_info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${onebot.token}` },
      body: JSON.stringify({ user_id: Number(uid) }),
      signal: AbortSignal.timeout(5000),
    })
    if (!r.ok) return null
    const j = await r.json()
    const nick = String(j?.data?.nick || '').trim()
    return nick || null
  } catch { return null }
}

// ── 1. chatlog：uid → 用过的昵称（带会话，便于人工核对） ────────────────
const byUid = new Map()
if (existsSync(CHATLOG_DIR)) {
  for (const f of readdirSync(CHATLOG_DIR).filter((x) => x.endsWith('.jsonl'))) {
    let text = ''
    try { text = readFileSync(join(CHATLOG_DIR, f), 'utf8') } catch { continue }
    for (const line of text.split('\n')) {
      const s = line.trim()
      if (!s) continue
      let r
      try { r = JSON.parse(s) } catch { continue }
      const uid = String(r.uid ?? '').trim()
      const who = String(r.who ?? '').trim()
      if (!uid || !who || who === 'bot') continue // bot 自己不算人
      let e = byUid.get(uid)
      if (!e) { e = { names: new Map(), chats: new Set(), n: 0 }; byUid.set(uid, e) }
      e.n++
      e.chats.add(String(r.chatId || ''))
      e.names.set(who, (e.names.get(who) || 0) + 1)
    }
  }
}

// ── 2. 实体表：name / aliases / 碎片数 ────────────────────────────────
const db = new DatabaseSync(MC_DB, { readOnly: true })
const ents = db.prepare(
  `SELECT id, name, aliases, fragment_count, status FROM entity_profiles`
).all()
db.close()

const parseAliases = (raw) => {
  try {
    const v = JSON.parse(raw || '[]')
    return Array.isArray(v) ? v.map((x) => String(x)) : []
  } catch { return [] }
}
const byName = new Map() // 名字 → [实体]
const labels = [] // 供前缀匹配：长的先试
for (const e of ents) {
  for (const label of new Set([String(e.name), ...parseAliases(e.aliases)])) {
    if (!label) continue
    if (!byName.has(label)) byName.set(label, [])
    byName.get(label).push(e)
    if (!labels.includes(label)) labels.push(label)
  }
}
labels.sort((a, b) => b.length - a.length)

// 昵称 → 实体：先全等，再「实体名是昵称前缀」（群昵称常带 ｜状态 / (备注) 尾巴）。
// 前缀匹配要求实体名 ≥2 字，避免「也」「鱼」这种一个字命中一片。
function resolveName(nick) {
  const hits = new Map()
  for (const e of byName.get(nick) || []) hits.set(e.id, e)
  if (hits.size) return [...hits.values()]
  const n = nick.trim()
  for (const label of labels) {
    if (label.length < 2) continue
    if (!n.startsWith(label)) continue
    const rest = n.slice(label.length)
    // 尾巴必须是分隔符或括号/空格，否则「某某爱吃」会把「某某」也吞了
    if (rest && !/^[\s|｜·・:：,，\-—_/（(【\[]/.test(rest)) continue
    for (const e of byName.get(label) || []) hits.set(e.id, e)
    break // 只认最长的那个前缀
  }
  return [...hits.values()]
}

// ── 3. 每个 uid 挑一个规范名：QQ 昵称优先，实体名兜底 ────────────────
const qqNicks = new Map()
const uids = [...byUid.keys()]
for (let i = 0; i < uids.length; i += 6) {
  const batch = uids.slice(i, i + 6)
  const got = await Promise.all(batch.map((u) => fetchQQNick(u)))
  batch.forEach((u, k) => { if (got[k]) qqNicks.set(u, got[k]) })
}

const out = {}
const report = []
for (const [uid, e] of byUid) {
  const nicknames = [...e.names.keys()]
  const hits = new Map() // 实体 id → 实体
  for (const n of nicknames) for (const ent of resolveName(n)) hits.set(ent.id, ent)
  const active = [...hits.values()].filter((x) => (x.status || 'active') === 'active')
  const pool = active.length ? active : [...hits.values()]
  pool.sort((a, b) => (b.fragment_count || 0) - (a.fragment_count || 0) || a.id - b.id)

  // 首选：onebot 的 QQ 昵称；再退到「该昵称能命中实体」的那个实体名；最后退到用得最多的昵称
  const qqNick = qqNicks.get(uid) || null
  const nickEntity = qqNick ? resolveName(qqNick) : []
  const nickActive = nickEntity.filter((x) => (x.status || 'active') === 'active')
  const nickPool = (nickActive.length ? nickActive : nickEntity)
    .sort((a, b) => (b.fragment_count || 0) - (a.fragment_count || 0))
  const winner = (qqNick ? (nickPool[0] || pool[0]) : pool[0]) || null
  const topNick = [...e.names.entries()].sort((a, b) => b[1] - a[1])[0][0]
  const name = qqNick || (winner ? winner.name : topNick)
  out[uid] = {
    name,
    src: qqNick ? 'qq-nick' : (winner ? 'entity' : 'top-nick'),
    entityId: winner ? winner.id : null,
    aliases: nicknames,
    // 同一账号命中多个实体 → 同一个人分身，merge 里列出待并的
    merge: pool.length > 1 ? pool.slice(1).map((x) => x.id) : [],
  }
  report.push({ uid, msgs: e.n, chats: e.chats.size, nicknames, qqNick, src: out[uid] ? out[uid].src : '', picked: `${name}${winner ? `(#${winner.id},${winner.fragment_count})` : ''}`, candidates: pool.map((x) => `#${x.id}${x.name}`) })
}

// ── 4. 输出 ──────────────────────────────────────────────────────────
report.sort((a, b) => b.nicknames.length - a.nicknames.length || b.msgs - a.msgs)
let multi = 0
for (const r of report) {
  const flag = r.nicknames.length > 1 ? '多昵称' : '      '
  if (r.nicknames.length > 1) multi++
  console.log(`${flag} uid=${r.uid} [${r.src}] 消息${String(r.msgs).padStart(5)} 会话${r.chats} → ${r.picked}`)
  if (r.nicknames.length > 1 || r.candidates.length > 1) {
    console.log(`         昵称: ${r.nicknames.join(' / ')}`)
    if (r.candidates.length > 1) console.log(`         候选实体: ${r.candidates.join(' ')}`)
  }
}
console.log(`\n账号 ${report.length} 个，其中多昵称 ${multi} 个，拿到规范名 ${Object.keys(out).length} 个`)
const unmatched = report.filter((r) => !r.picked).map((r) => r.uid)
if (unmatched.length) console.log(`没有对应实体的账号: ${unmatched.join(', ')}`)

if (dryRun) {
  console.log('\n(dry-run，没有写文件)')
} else {
  mkdirSync(join(OUT, '..'), { recursive: true })
  writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n')
  console.log(`\n已写入 ${OUT}`)
}
