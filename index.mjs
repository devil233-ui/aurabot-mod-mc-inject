// 把 MemoryConstellations 接进每一轮对话，并把 aura 的聊天记录回填给它。
//
// 两件事放在同一个模块里，因为它们是同一条链的两头：
//   收：api.every 定时把 chatlog 增量写进 MC 的 POST /api/messages
//   发：听 aura 的 `prompt` 事件，在用户这句话前面插一段「记忆库里相关的事」
//
// 注入只作用于这一轮，不写进会话、不产生 system 消息（塞 role=system 会把 DSH
// 会话写坏：message must have role "user"）。检索走 MC 自己的出站接口
// POST /api/recall（只读），返回它格式化好的文本。

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

const MC_BASE = 'http://127.0.0.1:3100'
const MC_RECALL = MC_BASE + '/api/recall'
const MC_MESSAGES = MC_BASE + '/api/messages'

// aura 插件的聊天记录目录；面板可覆盖
const CHATLOG_DIR = '/root/.dsh/plugins-data/aurabot/chatlog'
// MC 的库文件：读它的 chats 表，把「QQ 群 123」自动认成 group:123
const MC_DB = '/opt/memory-constellations/sanctuary.db'
// DSH 会话根目录与无标题时的兜底前缀名
const DSH_SESSIONS_DIR = '/root/.dsh/sessions'
const FALLBACK_AUTONOMY_TITLE = '网页工作间'

// 面板下拉的候选：模块加载时探一次（热重载会重探），探不到就只剩默认项
function detectChatlogDirs() {
  const out = []
  try {
    for (const d of readdirSync('/root/.dsh/plugins-data')) {
      const p = join('/root/.dsh/plugins-data', d, 'chatlog')
      if (p === CHATLOG_DIR) continue
      try { if (statSync(p).isDirectory()) out.push({ value: p, label: p }) } catch { /* 不是目录 */ }
    }
  } catch { /* 连 plugins-data 都没有就只留默认项 */ }
  return out
}

function detectMcDbs() {
  const out = []
  try {
    for (const d of readdirSync('/opt')) {
      const p = join('/opt', d, 'sanctuary.db')
      if (p === MC_DB) continue
      try { if (statSync(p).isFile()) out.push({ value: p, label: p }) } catch { /* 不是文件 */ }
    }
  } catch { /* 同上 */ }
  return out
}

// 面板存下来的布尔可能是 true / 'true' / 1，统一归一化再过判断
const isOn = (v) => v === true || v === 'true' || v === 1 || v === '1'
const isOff = (v) => v === false || v === 'false' || v === 0 || v === '0'

const pad = (x) => String(x).padStart(2, '0')

// 毫秒 → 'YYYY-MM-DD HH:MM:SS'（本地时区；toISOString 是 UTC，凌晨会差出一天）
function fmtTime(ms) {
  const d = new Date(Number(ms))
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function readJsonl(file) {
  const out = []
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { return out }
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s) continue
    try { out.push(JSON.parse(s)) } catch { /* 跳过坏行 */ }
  }
  return out
}

// 账号 uid → 规范昵称。MC 是 1 对 1 的设计，入库没有身份字段，群聊只能靠正文前缀认人；
// 同一个人换昵称就会被拆成多个实体。所以回填时把前缀统一成「规范昵称」。
// 映射由 /root/DSH/bin/mc-uid-names.mjs 生成（从 chatlog 的 uid 与库里已有实体反推）。
const UID_NAMES_FILE = join(dirname(fileURLToPath(import.meta.url)), '../../modules-data/mc-inject/uid-names.json')
let uidNames = { mtimeMs: 0, map: {} }
function loadUidNames() {
  try {
    const st = statSync(UID_NAMES_FILE)
    if (st.mtimeMs === uidNames.mtimeMs) return uidNames.map
    const raw = JSON.parse(readFileSync(UID_NAMES_FILE, 'utf8'))
    const map = {}
    for (const [uid, v] of Object.entries(raw || {})) {
      const name = typeof v === 'string' ? v : v?.name
      if (name) map[uid] = String(name)
    }
    uidNames = { mtimeMs: st.mtimeMs, map }
  } catch { /* 没有映射文件就退回昵称 */ }
  return uidNames.map
}

// 一条 chatlog 记录 → MC 的 /api/messages 报文
function toPayload(rec, chatId, isGroup) {
  const who = String(rec.who || '')
  const isBot = who === 'bot'
  let content = String(rec.text ?? '').trim()
  if (!content) return null
  // 群聊里把昵称拼进正文，MC 抽取时才分得清谁说的（与旧的独立桥同一约定）；
  // 有 uid 映射时用规范昵称，避免同一个人在不同群的马甲被当成新实体。
  if (isGroup && who && !isBot) {
    const canon = rec.uid ? loadUidNames()[String(rec.uid)] : null
    content = `${canon || who}：${content}`
  }
  return {
    chat_id: chatId,
    sender: isBot ? 'ai' : 'user',
    content,
    timestamp: fmtTime(rec.t),
  }
}

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function decodeSessionZstd(buf) {
  const offsets = []
  let idx = 0
  while ((idx = buf.indexOf(ZSTD_MAGIC, idx)) !== -1) {
    offsets.push(idx)
    idx += 4
  }
  const events = []
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i]
    const end = i + 1 < offsets.length ? offsets[i + 1] : buf.length
    const raw = buf.subarray(start, end)
    for (const trim of [0, 4, 8, 12, 16]) {
      if (raw.length <= trim) continue
      try {
        const text = zstdDecompressSync(raw.subarray(0, raw.length - trim)).toString('utf8')
        for (const line of text.split('\n')) {
          const s = line.trim()
          if (!s) continue
          try { events.push(JSON.parse(s)) } catch { /* 跳过损坏行 */ }
        }
        break
      } catch { /* 帧尾可能带 framing 长度后缀，继续尝试裁剪 */ }
    }
  }
  return events
}

function inspectAutonomySession(events) {
  let title = ''
  let hasAutonomyWake = false
  for (const ev of events) {
    if (ev.type === 'session/title' && ev.data?.title) title = String(ev.data.title).trim()
    else if (ev.type === 'user/message' && ev.data?.source?.kind === 'plugin:dsh-autonomy') hasAutonomyWake = true
  }
  if (!hasAutonomyWake || /^QQ(?:\s|·|$)/i.test(title)) return { isAutonomy: false, title }
  const isAutonomy = title.includes('小房间') || title.includes('工作间') || title.includes('自主意识')
  return { isAutonomy, title }
}

function extractMessageText(content, { fallbackMedia = false } = {}) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const text = content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n')
    .trim()
  if (text) return text
  if (fallbackMedia && content.some((c) => c && c.type && c.type !== 'text')) return '[图片]'
  return ''
}

// 从自主会话中增量抽取两类已收尾（turn/end）的轮次，动态使用当前会话标题作前缀：
// - 网页人工轮（source.kind === 'user'）：抽取 user 原话与最终 ai 回复（同轮 steer 合并）；
// - 自主唤醒轮（source.kind === 'plugin:dsh-autonomy'）：跳过系统唤醒提示词，只抽取收尾后的最终 ai 总结。
function extractAutonomyTurns(events, { lastSeq = 0, wakeLastSeq = 0, includeWake = true } = {}) {
  const { isAutonomy, title } = inspectAutonomySession(events)
  if (!isAutonomy) return { isAutonomy: false, turns: [] }
  const prefix = `[${title || FALLBACK_AUTONOMY_TITLE}] `
  const turns = []

  for (let i = 0; i < events.length; i++) {
    const ev = events[i]
    if (ev.type !== 'user/message') continue
    const srcKind = ev.data?.source?.kind
    const isWake = srcKind === 'plugin:dsh-autonomy'
    if (srcKind !== 'user' && !(includeWake && isWake)) continue

    const cursor = isWake ? wakeLastSeq : lastSeq
    if (!Number.isFinite(Number(ev.seq)) || Number(ev.seq) <= cursor) continue

    const users = isWake ? [] : [ev]
    let lastAsst = null
    let endSeq = 0
    let endIdx = -1
    let interruptedAt = -1

    for (let j = i + 1; j < events.length; j++) {
      const e2 = events[j]
      if (e2.type === 'user/message') {
        const kind = e2.data?.source?.kind
        if (!isWake && kind === 'user') {
          if (Number(e2.seq) > lastSeq) users.push(e2)
          continue
        }
        if (kind === 'user' || kind === 'plugin:dsh-autonomy') {
          interruptedAt = j
          break
        }
      } else if (e2.type === 'turn/start') {
        interruptedAt = j
        break
      } else if (e2.type === 'assistant/message') {
        const txt = extractMessageText(e2.data?.message?.content)
        if (txt) lastAsst = { text: txt, t: e2.time || ev.time }
      } else if (e2.type === 'turn/end') {
        endSeq = Number(e2.seq)
        endIdx = j
        break
      }
    }

    if (endIdx === -1) {
      if (interruptedAt !== -1) {
        i = interruptedAt - 1
        continue
      }
      // 尚未看到 turn/end，说明当前轮次可能还在跑；留待下一轮同步再采。
      break
    }

    const msgs = []
    for (const u of users) {
      const ut = extractMessageText(u.data?.content, { fallbackMedia: true })
      if (ut) msgs.push({ sender: 'user', content: prefix + ut, timestamp: fmtTime(u.time || lastAsst?.t || Date.now()) })
    }
    if (lastAsst?.text) {
      const fallbackTime = (users.at(-1) || ev).time || Date.now()
      msgs.push({ sender: 'ai', content: prefix + lastAsst.text, timestamp: fmtTime(lastAsst.t || fallbackTime) })
    }
    turns.push({ kind: isWake ? 'wake' : 'web', endSeq, msgs })
    i = endIdx
  }

  turns.sort((a, b) => a.endSeq - b.endSeq)
  return { isAutonomy: true, turns }
}

function scanAutonomySessionFiles(rootDir) {
  const out = []
  let workspaces = []
  try { workspaces = readdirSync(rootDir, { withFileTypes: true }) } catch { return out }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue
    const wsDir = join(rootDir, ws.name)
    let sessions = []
    try { sessions = readdirSync(wsDir, { withFileTypes: true }) } catch { continue }
    for (const sess of sessions) {
      if (!sess.isDirectory() || !sess.name.startsWith('session-')) continue
      const file = join(wsDir, sess.name, 'session.v4.jsonl.zstd')
      try {
        const st = statSync(file)
        if (st.isFile()) out.push({ sid: sess.name, file, mtimeMs: st.mtimeMs })
      } catch { /* 无会话日志文件 */ }
    }
  }
  return out.sort((a, b) => a.mtimeMs - b.mtimeMs)
}

export default {
  id: 'mc-inject',
  name: '每轮记忆注入（MC）',
  version: '0.3.0',
  api: 1,
  description: '每轮自动从 MemoryConstellations 召回相关记忆塞进这一轮；同时把 aura 的聊天记录增量回填进记忆库。',
  defaults: {
    enabled: true,
    limit: 6,
    minChars: 6,
    maxChars: 600,
    timeoutMs: 1500,
    cacheSeconds: 60,
    tool: false,
    ingest: false,
    ingestAutonomy: true,
    ingestAutonomyWake: true,
    ingestMinutes: 5,
    ingestBatch: 500,
    chatlogDir: '',
    ingestDb: '',
    ingestMap: '',
  },
  settings: [
    { key: 'enabled', label: '启用召回', type: 'switch', hint: '关掉后每轮不再查记忆库，行为回到普通对话' },
    { key: 'limit', label: '最多几条', type: 'number', min: 1, max: 20, step: 1, hint: 'MC 单次召回上限 20' },
    { key: 'minChars', label: '太短的话不查', type: 'number', min: 1, max: 50, step: 1, hint: '短于这个字数的句子不查，省一次请求' },
    { key: 'maxChars', label: '塞进上下文最多多少字', type: 'number', min: 100, max: 4000, step: 100, hint: '超出截断，防止一段记忆把上下文撑满' },
    { key: 'timeoutMs', label: '超时（毫秒）', type: 'number', min: 200, max: 10000, step: 100, hint: '查不到就当没有，不耽误回复' },
    { key: 'cacheSeconds', label: '同一句话缓存秒数', type: 'number', min: 0, max: 3600, step: 10, hint: '防止同一句被追问时重复请求' },
    { key: 'tool', label: '注册 recall_memory 工具', type: 'switch', hint: '关掉后只做每轮注入；合并召回（MC+本地）由 memory 模块提供，两个模块同名工具会被宿主判重名而丢弃后者' },
    { key: 'ingest', label: '回填聊天记录到记忆库', type: 'switch', hint: '接管原来独立脚本 aura-to-mc 的活。开了它就该停掉那个脚本的定时器，否则两边各写各的进度会重复入库' },
    { key: 'ingestAutonomy', label: '同步小房间网页互动', type: 'switch', hint: '需同时开启「回填聊天记录到记忆库」：自动追踪自主会话（换新会话自动跟进），把你在网页里发的消息与她的最终回复带当前会话标题前缀写进主人私聊记忆槽位' },
    { key: 'ingestAutonomyWake', label: '同步自主唤醒总结', type: 'switch', hint: '需同时开启上面两项：跳过系统唤醒提示词，只把她每次自主醒来收尾后的最终总结带当前会话标题前缀写进主人私聊记忆槽位' },
    { key: 'ingestMinutes', label: '回填间隔', type: 'select', options: [
      { value: 1, label: '1 分钟' },
      { value: 5, label: '5 分钟（默认）' },
      { value: 15, label: '15 分钟' },
      { value: 30, label: '30 分钟' },
      { value: 60, label: '1 小时' },
    ], hint: '改了要重载模块才生效' },
    { key: 'ingestBatch', label: '每轮最多回填条数', type: 'select', options: [
      { value: 100, label: '100 条（最轻）' },
      { value: 500, label: '500 条（默认）' },
      { value: 2000, label: '2000 条（补历史快些）' },
      { value: 5000, label: '5000 条（一口气补完）' },
    ], hint: '首次开启要补历史时靠它分批，免得一次卡太久' },
    { key: 'chatlogDir', label: 'chatlog 目录', type: 'select', options: [
      { value: '', label: '默认（' + CHATLOG_DIR + '）' },
      ...detectChatlogDirs(),
    ], hint: '只有同时装了别的 aurabot 实例才需要换' },
    { key: 'ingestDb', label: 'MC 数据库', type: 'select', options: [
      { value: '', label: '默认（' + MC_DB + '）' },
      { value: '-', label: '关闭自动认群' },
      ...detectMcDbs(),
    ], hint: '读它的会话表，把「QQ 群 xxx」自动认成 group:xxx；关掉就只能手填映射' },
    { key: 'ingestMap', label: '额外会话映射', type: 'textarea', placeholder: '{"group:123456": 103}', hint: '自动认群认不出来的才需要填，一般留空' },
  ],
  setup(api) {
    const cache = new Map() // query → { at, text }
    const cleanQuery = (s) => String(s || '')
      .replace(/\[(?:图片|动画表情|表情|语音|视频|文件|转发聊天记录|合并转发|卡片|链接|小程序|音乐|位置|戳一戳|发来一条语音|发来一张图片)[^\]]*\]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()

    const recall = async (query) => {
      const cfg = { ...api.defaults, ...(api.settings() || {}) }
      if (!isOn(cfg.enabled)) return ''
      const q = cleanQuery(query)
      if (q.length < Number(cfg.minChars || 6)) return ''
      const hit = cache.get(q)
      const ttl = Number(cfg.cacheSeconds || 60) * 1000
      if (hit && Date.now() - hit.at < ttl) return hit.text
      let text = ''
      try {
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), Number(cfg.timeoutMs || 1500))
        const res = await fetch(MC_RECALL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: q, limit: Math.min(Number(cfg.limit || 6), 20) }),
          signal: ctrl.signal,
        }).finally(() => clearTimeout(timer))
        const data = await res.json().catch(() => null)
        if (data && data.success && Number(data.count) > 0) {
          const body = String(data.formatted || '').trim()
          if (body) {
            text = '【你自己记着的事（记忆库检索仅为线索，与实证/当前聊天/人格卡等（详见骨架优先级啊）冲突时当场摊开提出，不得静默覆盖）】\n'
              + body.slice(0, Number(cfg.maxChars || 600))
          }
        }
      } catch (error) {
        api.log.debug('召回失败：' + (error?.message ?? String(error)))
      }
      cache.set(q, { at: Date.now(), text })
      if (cache.size > 200) cache.delete(cache.keys().next().value)
      return text
    }

    api.on('prompt', async (content, info) => {
      try {
        const chat = info?.chat
        if (!chat || chat.kind === 'system') return content
        if (!Array.isArray(content)) return content
        const block = await recall(info.queryText)
        if (!block) {
          api.log.debug(`召回：没有相关记忆（${String(info.queryText || '').slice(0, 20)}）`)
          return content
        }
        api.log.debug(`召回：注入 ${block.length} 字（${String(info.queryText || '').slice(0, 20)}）`)
        return [{ type: 'text', text: block }, ...content]
      } catch {
        return content
      }
    })


    // 合并召回（MC + 本地库）由 memory 模块提供；这里默认不再注册同名工具，
    // 否则同名工具会被宿主判为重名而丢弃（日志：工具 recall_memory 重名）。
    // 想回到「只查 MC」的老行为：把 ext['mc-inject'].tool 设回 true，并关掉 memory 的合并工具。
    if (!isOff(api.settings()?.tool)) api.tool(() => [
      api.defineTool({
        name: 'recall_memory',
        description: '想不起来某件事时，主动去记忆库里搜一下（比如「上次他说想要什么」「那部片子叫什么」）。返回的是旧记忆原文，可能不准。',
        properties: {
          query: { type: 'string', description: '要搜的关键词或一句话' },
          limit: { type: 'number', description: '最多几条，默认 6，上限 20' },
        },
        required: ['query'],
        execute: async ({ query, limit }) => {
          const q = String(query || '').trim()
          if (!q) return { ok: false, message: '要搜什么？' }
          try {
            const res = await fetch(MC_RECALL, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ query: q, limit: Math.min(Number(limit || 6), 20) }),
            })
            const data = await res.json()
            if (!data?.success) return { ok: false, message: '记忆库没答上来：' + String(data?.error ?? res.status) }
            if (!Number(data.count)) return { ok: true, message: '记忆库里没有相关的' }
            return { ok: true, message: String(data.formatted || '').slice(0, 1200) }
          } catch (error) {
            return { ok: false, message: '查记忆库失败：' + (error?.message ?? String(error)) }
          }
        },
      }),
    ])

    // ── 回填：aura 的 chatlog → MC ────────────────────────────────────
    // 这条路以前是独立脚本 + systemd 定时器（/root/DSH/bin/aura-to-mc.js）。
    // 搬进来后跟模块同生共死：调试模式不跑、模块卸载自动停，也不用维护第二份代码。
    // 每次全扫 chatlog 目录（实测 23 个文件 1.2 万条 0.5 秒），靠进度文件跳过已同步。
    const stateFile = (() => {
      try { return typeof api.dataDir === 'function' ? api.dataDir('ingest-state.json') : null } catch { return null }
    })()

    const readState = () => {
      if (!stateFile) return { lastT: {}, autonomy: {} }
      try {
        const s = JSON.parse(readFileSync(stateFile, 'utf8'))
        return {
          lastT: s?.lastT && typeof s.lastT === 'object' ? s.lastT : {},
          autonomy: s?.autonomy && typeof s.autonomy === 'object' ? s.autonomy : {},
        }
      } catch { return { lastT: {}, autonomy: {} } }
    }
    const saveState = (s) => {
      if (!stateFile) return
      try { writeFileSync(stateFile, JSON.stringify(s, null, 2)) } catch (error) { api.log.warn?.('回填进度保存失败：' + error.message) }
    }

    // aura 的会话键（private:<qq> / group:<群号>）→ MC 的 chats.id
    const loadChatMap = async (cfg) => {
      const map = {}
      if (cfg.ingestMap) {
        try {
          const extra = JSON.parse(String(cfg.ingestMap))
          if (extra && typeof extra === 'object') for (const k of Object.keys(extra)) map[k] = Number(extra[k])
        } catch { api.log.warn?.('会话映射不是合法 JSON，按没用处理') }
      }
      const dbPath = String(cfg.ingestDb ?? '').trim() || MC_DB
      if (dbPath === '-') return map
      let DatabaseSync = null
      try { ({ DatabaseSync } = await import('node:sqlite')) } catch { return map } // Node < 22 就只用手填映射
      let db = null
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        for (const row of db.prepare('SELECT id, name FROM chats').all()) {
          const name = String(row.name || '').trim()
          const g = /^QQ\s*群\s*(\d+)$/.exec(name)
          const p = /^QQ\s*私聊\s*(\d+)$/.exec(name)
          const key = g ? `group:${g[1]}` : p ? `private:${p[1]}` : null
          if (key && map[key] === undefined) map[key] = row.id
        }
      } catch (error) {
        api.log.debug?.('读不到 MC 会话表（' + error.message + '），只用已有映射')
      } finally {
        try { db?.close?.() } catch { /* 忽略 */ }
      }
      return map
    }

    const postMcMessage = async (payload) => {
      const res = await fetch(MC_MESSAGES, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const body = await res.text()
      let json = null
      try { json = JSON.parse(body) } catch { /* 非 JSON */ }
      // 302→/login 时 fetch 会跟到登录页并返回 200 HTML，必须确认真是 JSON 成功
      if (!res.ok || !json || json.success !== true) throw new Error(`ingest ${res.status}: ${body.slice(0, 120)}`)
    }

    const syncOnce = async () => {
      const cfg = { ...api.defaults, ...(api.settings() || {}) }
      if (!isOn(cfg.ingest)) return null
      if (!stateFile) { api.log.warn?.('拿不到模块数据目录，回填跳过'); return null }
      const dir = String(cfg.chatlogDir || '').trim() || CHATLOG_DIR
      let files = []
      try {
        files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort().map((f) => join(dir, f))
      } catch (error) {
        api.log.debug?.('读不到 chatlog 目录（' + error.message + '），回填跳过')
        return null
      }
      const map = await loadChatMap(cfg)
      const state = readState()
      const batch = Math.max(1, Number(cfg.ingestBatch || 500))
      let sent = 0, skipped = 0, unknown = 0
      for (const file of files) {
        const recs = readJsonl(file).sort((a, b) => Number(a.t) - Number(b.t))
        for (const rec of recs) {
          const key = String(rec.chatId || '')
          const chatId = map[key]
          if (!chatId) { unknown++; continue }
          const t = Number(rec.t)
          if (!Number.isFinite(t) || t <= Number(state.lastT[key] || 0)) { skipped++; continue }
          const payload = toPayload(rec, chatId, key.startsWith('group:'))
          if (!payload) { skipped++; continue }
          try {
            await postMcMessage(payload)
          } catch (error) {
            // 写不进去就把进度落盘再退出，别让一条坏消息把后面全堵死
            saveState(state)
            api.log.warn?.(`回填写入失败（${key}）：${error.message}`)
            return { sent, skipped, unknown, error: error.message }
          }
          state.lastT[key] = t
          sent++
          if (sent >= batch) {
            saveState(state)
            api.log.debug?.(`回填：本轮写满 ${sent} 条（还有待补，下一轮继续）`)
            return { sent, skipped, unknown, more: true }
          }
        }
      }

      // 自主小房间（网页人工互动 + 可选自主唤醒总结）→ 主人私聊 MC 槽位（动态使用当前会话标题作前缀）
      let autoSent = 0
      const wantWeb = isOn(cfg.ingestAutonomy)
      const wantWake = cfg.ingestAutonomyWake === undefined ? true : isOn(cfg.ingestAutonomyWake)
      if (wantWeb && sent < batch) {
        const ownerQQ = String(api.config?.()?.ownerQQ || '').trim()
        const ownerChatId = (ownerQQ && map['private:' + ownerQQ]) || Object.entries(map).find(([k]) => k.startsWith('private:'))?.[1] || null
        if (ownerChatId) {
          for (const item of scanAutonomySessionFiles(DSH_SESSIONS_DIR)) {
            const prev = state.autonomy[item.sid]
            const needWakeInit = wantWake && prev?.isAutonomy && prev.wakeLastSeq === undefined && (Date.now() - item.mtimeMs < 24 * 3600 * 1000)
            if (prev && prev.mtimeMs === item.mtimeMs && !needWakeInit) continue
            let events = null
            try { events = decodeSessionZstd(readFileSync(item.file)) } catch (error) {
              api.log.debug?.(`读取工作间日志失败（${item.sid}）：${error.message}`)
              continue
            }
            let webSeq = Number(prev?.lastSeq || 0)
            let wakeSeq = prev?.wakeLastSeq !== undefined ? Number(prev.wakeLastSeq) : 0
            const hasWakeCursor = prev?.wakeLastSeq !== undefined
            const { isAutonomy, turns } = extractAutonomyTurns(events, { lastSeq: webSeq, wakeLastSeq: wakeSeq, includeWake: wantWake })
            if (!isAutonomy) {
              state.autonomy[item.sid] = { mtimeMs: item.mtimeMs, isAutonomy: false, lastSeq: 0 }
              continue
            }
            let finishedFile = true
            for (const turn of turns) {
              if (sent >= batch) { finishedFile = false; break }
              for (const msg of turn.msgs) {
                try {
                  await postMcMessage({ chat_id: ownerChatId, ...msg })
                } catch (error) {
                  saveState(state)
                  api.log.warn?.(`工作间互动回填失败（${item.sid}）：${error.message}`)
                  return { sent, autoSent, skipped, unknown, error: error.message }
                }
                sent++
                autoSent++
              }
              if (turn.kind === 'wake') wakeSeq = turn.endSeq
              else webSeq = turn.endSeq
              const recState = { mtimeMs: prev?.mtimeMs || 0, isAutonomy: true, lastSeq: webSeq }
              if (wantWake || hasWakeCursor) recState.wakeLastSeq = wakeSeq
              state.autonomy[item.sid] = recState
            }
            if (finishedFile) {
              const recState = { mtimeMs: item.mtimeMs, isAutonomy: true, lastSeq: webSeq }
              if (wantWake || hasWakeCursor) recState.wakeLastSeq = wakeSeq
              state.autonomy[item.sid] = recState
            }
            if (sent >= batch) {
              saveState(state)
              api.log.debug?.(`回填：本轮写满 ${sent} 条（工作间 ${autoSent} 条，还有待补，下一轮继续）`)
              return { sent, autoSent, skipped, unknown, more: true }
            }
          }
        }
      }

      saveState(state)
      if (sent || autoSent || unknown) api.log.debug?.(`回填：写入 ${sent} 条（含工作间 ${autoSent} 条），跳过 ${skipped} 条，未知会话 ${unknown} 条`)
      return { sent, autoSent, skipped, unknown }
    }

    // 间隔在注册时定死：改了 ingestMinutes 要重载模块才生效（宿主会按配置重载）。
    const minutes = Math.max(1, Number(api.settings()?.ingestMinutes || 5))
    api.every(minutes * 60_000, syncOnce, '回填聊天记录到 MC')
  },
}
