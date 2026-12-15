/**
 * hub-loader.mjs — bench 脚本共用的「读库」模块（唯一口径）
 *
 * 为什么需要（2026-12-15 收尾时发现）：
 *   4 个 bench 脚本（score-bench / bench-ablate / diag-ku / bench-perf）各自复制了一份
 *   `splitFrontmatter()` + 读库循环，**已经不一致**：
 *     · bench-ablate 没有排除点文件 ⇒ 把 `.triggers.md` 当正文（多 1 篇）
 *       结果它报的 KU Top1=68.4% 而 score-bench 报 65.8% —— 同一件事两套数字
 *     · bench-ablate 的 splitFrontmatter 不解析 metadata 子块 ⇒ type 恒空
 *       ⇒ 类型权重/衰减全部走默认值
 *   benchmark 的数字一旦有两套口径，就没人能信了。
 *
 * 口径（与插件 lib/index.js / MCP mcp-server.mjs 完全一致）：
 *   · 只收 `<name>.md`，排除 MEMORY.md、点文件（.triggers.md…）、下划线前缀
 *   · metadata 子块（缩进键）必须解析：type/kind/tier 直接进 metaByFile
 *   · 索引用 parseIndex，触发表用 parseTriggers；别名表 .entity-aliases.json
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { prepareRetrieval, parseIndex, parseTriggers } from '../lib/retrieval.mjs'

/** 拆 frontmatter：返回 { fields（含 metadata 子对象）, body }。 */
export function splitFrontmatter(text) {
  const t = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!t.startsWith('---\n')) return { fields: {}, body: t }
  const end = t.indexOf('\n---', 3)
  if (end < 0) return { fields: {}, body: t }
  const fields = {}
  const meta = {}
  for (const line of t.slice(4, end).split('\n')) {
    if (!line.trim() || /^\s/.test(line)) continue
    const m = /^([A-Za-z0-9_.-]+):(.*)$/.exec(line)
    if (m) fields[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
  }
  const metaBlock = /\nmetadata:\n((?:\s+[A-Za-z0-9_.-]+:.*\n?)+)/.exec(t.slice(4, end))
  if (metaBlock) {
    for (const line of metaBlock[1].split('\n')) {
      const m = /^\s+([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line)
      if (m) meta[m[1]] = m[2].trim().replace(/^["']|["']$/g, '')
    }
  }
  return { fields: { ...fields, metadata: meta }, body: t.slice(end + 4).replace(/^\n+/, '') }
}

/**
 * 读一个记忆库，返回 prepareRetrieval 的完整入参形状。
 * @param {string} hub
 * @returns {{docs:Array, metaByFile:Map, indexRows:Array, triggers:Array,
 *            indexText:string, triggerText:string, manualAliases:object|null}}
 */
export function loadHub(hub) {
  const docs = []
  const metaByFile = new Map()
  for (const name of readdirSync(hub)) {
    if (!name.endsWith('.md') || name === 'MEMORY.md') continue
    // 与插件/MCP 同口径：点文件与下划线前缀（.triggers.md、_backup-*.md）不是正文
    if (name.startsWith('.') || name.startsWith('_')) continue
    const full = join(hub, name)
    try {
      if (!statSync(full).isFile()) continue
    } catch {
      continue
    }
    const text = readFileSync(full, 'utf8')
    const { fields, body } = splitFrontmatter(text)
    docs.push({ id: name, file: name, name: basename(name, '.md'), body, raw: text })
    metaByFile.set(name, {
      name: basename(name, '.md'),
      type: fields.metadata?.type || fields.type || '',
      kind: fields.metadata?.kind || '',
      tier: fields.metadata?.tier || '',
      description: fields.description || '',
      lastVerified: fields.metadata?.lastVerified,
      reviewAfter: fields.metadata?.reviewAfter,
    })
  }
  const indexText = (() => {
    try {
      return readFileSync(join(hub, 'MEMORY.md'), 'utf8')
    } catch {
      return ''
    }
  })()
  const triggerText = (() => {
    try {
      return readFileSync(join(hub, '.triggers.md'), 'utf8')
    } catch {
      return ''
    }
  })()
  let manualAliases = null
  try {
    manualAliases = JSON.parse(readFileSync(join(hub, '.entity-aliases.json'), 'utf8'))
  } catch {}
  return { docs, metaByFile, indexRows: parseIndex(indexText), triggers: parseTriggers(triggerText), indexText, triggerText, manualAliases }
}

/** 便捷版：读库 + prepareRetrieval 一步到位。返回 { prepared, loaded }。 */
export function buildPrepared(hub, retrieval = {}) {
  const h = loadHub(hub)
  const prepared = prepareRetrieval({
    docs: h.docs,
    triggers: h.triggers,
    indexRows: h.indexRows,
    metaByFile: h.metaByFile,
    manualAliases: h.manualAliases,
    retrieval,
  })
  return { prepared, loaded: h }
}
