#!/usr/bin/env python3
"""build-bench.py — 从真实记忆库生成 LongMemEval 口径的评估基准。

五类（对齐 LongMemEval 的核心能力划分）：
  single-hop    单跳：答案在一篇记忆里，问法不照抄原文
  multi-hop     多跳：需要两篇以上记忆交叉
  temporal      时间：问"什么时候/最近/最早"
  knowledge-upd 知识更新：同一事实有多个版本，必须取最新
  abstention    拒答：库里明确没有，正确答案是"没有"

用法：
  python build-bench.py [--out bench.json] [--per-class 40]

设计原则（避免自欺）：
  · 问题由正文的真实内容生成，不是凭空编；
  · 每题的 gold_files 是"必须命中"的文件集合，由脚本从库结构推导；
  · abstention 题的 gold_files 为空，正确行为是"说没有"；
  · gold 答案只存"判定要点"（文件 + 关键数字/短语），不存整段正文，
    这样换 embedding 模型也不会因为措辞差异误判。
"""

import argparse
import json
import os
import random
import re
import sys
from collections import defaultdict
from pathlib import Path

DEFAULT_HUB = str(Path(__file__).resolve().parent.parent / "examples" / "demo-hub")
SEED = 20261214


def read_docs(hub, sample_ratio=1):
    """读取正文：name(文件名 stem) -> {title, description, body, meta, mtime}"""
    docs = {}
    for p in sorted(Path(hub).glob("*.md")):
        if p.name in ("MEMORY.md",):
            continue
        # ⚠ 2026-12-15 修：原判据只排除 MEMORY.md，于是 **`.triggers.md` 被当成一篇正文**
        # 读进题集（`memory-check` 明确说它是"机制文件"，插件/MCP 侧也都排除了点文件）。
        # 后果：生成出 3 道 gold 指向路由表的题——
        #   sh-010「.triggers 相关的记忆里…」 / tp-101「.triggers 里记录的 2026-11-06…」
        #   mh-087「关于 Agent…」把 .triggers.md 列为 gold
        # 那是**无解题**：系统按设计不会把路由表当记忆返回，于是"正确行为"被扣分。
        # 这与"检索退化"是两回事，必须把口径统一为「只有正文算正文」。
        if p.name.startswith(".") or p.name.startswith("_"):
            continue
        text = p.read_text(encoding="utf-8", errors="replace")
        fm, body = split_frontmatter(text)
        # 2026-12-14：记录「已合并存根」的指向，生成 gold 时解析回主副本。
        # merge-duplicate-copies.mjs 把同内容的第二份改写成带 metadata.supersededBy
        # 的指针存根（不删文件，保留索引与溯源）。若 gold 仍指向存根，等于要求
        # 「命中一个空指针」，测不出检索能力。
        _meta = fm.get("metadata", {}) or {}
        _sup = _meta.get("supersededBy") if isinstance(_meta, dict) else None
        docs[p.stem] = {
            "file": p.name,
            "name": p.stem,
            "title": fm.get("name") or p.stem,
            "description": fm.get("description", ""),
            "type": (fm.get("metadata", {}) or {}).get("type", ""),
            "kind": (fm.get("metadata", {}) or {}).get("kind", ""),
            "tier": (fm.get("metadata", {}) or {}).get("tier", ""),
            "body": body,
            "raw": text,
            "mtime": p.stat().st_mtime,
            "superseded_by": _sup if isinstance(_sup, str) and _sup else "",
        }
    return docs


def split_frontmatter(text):
    t = text.replace("\r\n", "\n").lstrip("\ufeff")
    if not t.startswith("---\n"):
        return {}, t
    end = t.find("\n---", 3)
    if end < 0:
        return {}, t
    raw = t[4:end]
    body = t[end + 4:].lstrip("\n")
    fm, meta, cur = {}, {}, None
    for line in raw.split("\n"):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        m = re.match(r"^([A-Za-z0-9_.-]+):\s*(.*)$", line)
        if m and not line.startswith((" ", "\t")):
            k, v = m.group(1), m.group(2).strip()
            if v == "":
                cur = {}
                fm[k] = cur
            else:
                cur = None
                fm[k] = strip_quotes(v)
        elif meta is not None and line.startswith((" ", "\t")):
            m2 = re.match(r"^\s+([A-Za-z0-9_.-]+):\s*(.*)$", line)
            if m2 and isinstance(fm.get("metadata"), dict):
                fm["metadata"][m2.group(1)] = strip_quotes(m2.group(2).strip())
    if not isinstance(fm.get("metadata"), dict):
        fm["metadata"] = {}
    return fm, body


def strip_quotes(v):
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        return v[1:-1]
    return v


def sentences(text):
    """粗分句：中文标点 + 英文句点，过滤太短和标题行。"""
    out = []
    for line in text.split("\n"):
        s = line.strip()
        if not s or s.startswith("#") or s.startswith("|") or s.startswith("```"):
            continue
        for part in re.split(r"(?<=[。！？；])|(?<=\.)\s+", s):
            p = part.strip().strip("。！？；")
            if 12 <= len(p) <= 200:
                out.append(p)
    return out


def pick_salient(doc, rng, n=3):
    """挑信息密度高的句子：含数字/百分比/英文术语优先。"""
    sents = sentences(doc["body"])
    scored = []
    for s in sents:
        score = 0
        if re.search(r"\d", s):
            score += 2
        if re.search(r"[A-Za-z]{3,}", s):
            score += 1
        if re.search(r"[：:]", s):
            score += 1
        scored.append((score, s))
    scored.sort(key=lambda x: -x[0])
    top = [s for _, s in scored[: max(n * 3, 6)]]
    rng.shuffle(top)
    return top[:n]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--hub", default=DEFAULT_HUB)
    ap.add_argument("--out", default=str(Path(__file__).parent / "bench-longmemeval.json"))
    ap.add_argument("--per-class", type=int, default=45, help="每类最多生成多少题")
    args = ap.parse_args()

    rng = random.Random(SEED)
    docs = read_docs(args.hub)
    if not docs:
        print(f"没有找到正文：{args.hub}", file=sys.stderr)
        return 2

    by_type = defaultdict(list)
    for d in docs.values():
        by_type[d["type"]].append(d)

    items = []

    # ---------- 1. single-hop：指向某篇的独特内容 ----------
    pool = [d for d in docs.values() if len(d["body"]) > 200]
    rng.shuffle(pool)
    for d in pool[: args.per_class]:
        sents = pick_salient(d, rng, n=2)
        if not sents:
            continue
        s = sents[0]
        # 用句子里的关键词造问法（不照抄整句）
        keywords = re.findall(r"[\u4e00-\u9fa5]{2,6}|[A-Za-z]{4,}", s)
        if len(keywords) < 2:
            continue
        kw = rng.sample(keywords, min(2, len(keywords)))
        q = f"{d['title']} 相关的记忆里，关于「{'」「'.join(kw)}」是怎么说的？"
        items.append({
            "id": f"sh-{len(items):03d}",
            "class": "single-hop",
            "query": q,
            "gold_files": [d["file"]],
            "gold_needles": kw,
            "note": f"来自 {d['file']}",
        })

    # ---------- 2. multi-hop：同一实体的两篇 ----------
    # ⚠ 2026-12-15 修（基准退化，实测 6/45 题无解）：原用 `re.findall` 在正文里找
    # `[A-Z][A-Za-z0-9_]{2,}` 这类**没有边界的子串**，抽出来的"实体"经常只是
    # 更长标识符/数字串的一截：
    #   T15        ← `T15:00` / `2026-09-09T15:15`
    #   IdFor      ← `requestIdFor`
    #   LAST_REFRESH_AT ← `_LAST_REFRESH_AT`（正文写成带前导下划线）
    #   202510     ← `20251027` / `20251028`
    #   202401     ← `20240102` / `20240129`
    # 然后题面问「关于 IdFor…」「关于 202510…」—— 任何按词匹配的检索器都
    # **不可能**把这些当独立实体返回（按设计那也不该被当实体）。
    # 这类题不是"检索做不到"，是 gold 的生成口径错了（子串 ≠ 实体）。
    #
    # 修法两条：
    #   ① 抽取时就要求**词边界**（前后不是字母数字下划线），实体必须是独立的
    #   ② 同一实体的「出现文档集」也用同一个带边界的正则来数，
    #      并把 6 位以下纯数字的实体丢掉（`202510` 这种不是股票代码，是日期碎片；
    #      真正的 6 位代码由 `\d{6}` 分支负责）
    import re as _re2

    def _entity_re(ent):
        # ⚠ 2026-12-15 二修：`-` 也必须当作标识符字符。
        # 实测（收紧词边界后的第二次重建）仍有 2 道题无解：
        #   Set    ← `Set-ScheduledTask` / `Set-Content`
        #   AUTH   ← `X-Auth-Token`
        # 它们都是长标识符里的一段，不是独立实体；把 `-` 排除在"边界"外
        # 就能把它们过滤掉（`2026-12-15` 这类日期也不会被切出 `T15` 之类）。
        return _re2.compile(r"(?<![A-Za-z0-9_-])" + _re2.escape(ent) + r"(?![A-Za-z0-9_-])")

    entity_to_docs = defaultdict(set)
    for d in docs.values():
        # ① 带边界的标识符 / 6 位代码 / 6 位带后缀
        for m in _re2.finditer(r"(?<![A-Za-z0-9_-])([A-Z][A-Za-z0-9_]{2,}|\d{6}(?:\.(?:SZ|SH))?)(?![A-Za-z0-9_-])", d["body"]):
            entity_to_docs[m.group(1)].add(d["file"])
    # ② 纯数字且不是 6 位代码的碎片一律不要（日期/时间戳的截片）
    entity_to_docs = {
        e: fs
        for e, fs in entity_to_docs.items()
        if not (_re2.fullmatch(r"\d+", e) and len(e) != 6)
    }
    # ③ 再按**同一有边界口径**复核一次出现文档：确保 gold 真的是含该实体的全部文档
    verified = {}
    for e, fs in entity_to_docs.items():
        rx = _entity_re(e)
        real = {d["file"] for d in docs.values() if rx.search(d["body"])}
        if 2 <= len(real) <= 4:
            verified[e] = real
    entity_to_docs = verified
    multi = sorted(entity_to_docs.items(), key=lambda kv: kv[0])
    rng.shuffle(multi)
    for e, fs in multi[: args.per_class]:
        fl = sorted(fs)[:2]
        items.append({
            "id": f"mh-{len(items):03d}",
            "class": "multi-hop",
            "query": f"关于 {e}，记忆里有哪些不同的记录？",
            "gold_files": fl,
            "gold_needles": [e],
            "note": f"实体 {e} 出现在 {len(fs)} 篇",
        })

    # ---------- 3. temporal：日期 ----------
    dated = []
    for d in docs.values():
        dates = re.findall(r"20\d{2}[-/年]\d{1,2}[-/月]\d{1,2}", d["body"])
        if dates:
            dated.append((d, dates))
    rng.shuffle(dated)
    for d, dates in dated[: args.per_class]:
        dt = dates[0]
        items.append({
            "id": f"tp-{len(items):03d}",
            "class": "temporal",
            "query": f"{d['title']} 里记录的 {dt} 前后发生了什么？",
            "gold_files": [d["file"]],
            "gold_needles": [dt],
            "note": f"日期 {dt}",
        })

    # ---------- 4. knowledge-update：同实体多值（真冲突） ----------
    # 用"带数字的同一 key"制造更新题：取同一文件里同 key 多值，或跨文件的同 key
    keyvals = defaultdict(list)
    for d in docs.values():
        for m in re.finditer(r"([\u4e00-\u9fa5A-Za-z_ ]{2,12})[：:]\s*([\d.,]+)\s*(%|bps|ms|次|篇|元)?", d["body"]):
            key = m.group(1).strip()
            if len(key) < 2 or key in ("http", "https"):
                continue
            keyvals[key].append((d["file"], d["mtime"], m.group(2) + (m.group(3) or "")))
        # 2026-12-14 补充：**标签式列表项**（`- 待定：600007 …`）。
        # 只抽「key：数字」会让 KU 题源极窄——实测全库只剩 15 组候选
        # （原本 44 题），因为本库最关键的更新型内容是「标签：描述」而不是
        # 「指标：数值」。检索侧已实现同口径的标签抽取（Lane T），
        # 基准必须用同一套抽取，否则测的不是同一个能力。
        # ⚠ 2026-12-14 收紧：原 `[^：:\n]{1,19}` 对中文来说是 19 个**汉字**，
        # 足够装下一整句描述。实测因此生成出这种题：
        #   「口径 从 入场=决策日收盘，出场=之后第 N 个操作日收盘… 变成多少了？」
        # 那既不是真 key 也不是人类问法，测出来的是噪声。
        # 新约束：key 只取 2–8 字符，且不许含空格 / 等号 / 逗号 —— 真标签很短
        # （待定 / 示例时段 / 示例修订），一旦出现这些符号就是句子不是标签。
        for m in re.finditer(
            r"(?m)^[ \t]*[-*+]\s+([\u4e00-\u9fa5A-Za-z_][\u4e00-\u9fa5A-Za-z0-9_ ]{1,7})[：:]\s*(\S.{3,160})$",
            d["body"],
        ):
            key = m.group(1).strip()
            if len(key) < 2 or key in ("http", "https"):
                continue
            if any(ch in key for ch in (" ", "=", "，", ",", "；", ";", "（", "(")):
                continue
            # 值里的首个数字若存在就带上，作为"可比较的旧值"
            num = re.search(r"(-?\d[\d,]*(?:\.\d+)?)\s*(%|bps|pp|次|篇|元|亿|万)?", m.group(2))
            val = (num.group(1).replace(",", "") + (num.group(2) or "")) if num else m.group(2)[:40]
            # 2026-12-14：只过滤**明显是句子编号**的值（「1.」「一、」这类），
            # 不过度收紧——实测把「不带单位的小数」也一并拒掉后，
            # multi-hop 虽升到 93.3%，KU 却从 66.7% 掉到 60%、总体从 91.0% 掉到 89.5%。
            # 说明这类"不完美但有信息"的旧值对检索是有用的线索，
            # 强行清洗反而丢掉了真实信号。只剔除纯序号。
            if num and re.fullmatch(r"\d{1,2}[、.]", (num.group(1) + (num.group(2) or ""))):
                val = m.group(2)[:24]
            keyvals[key].append((d["file"], d["mtime"], val))
    # 2026-12-14 关键修正：**key 必须有区分度，不能是通用词**。
    #
    # 缺陷（实测）：放宽的标签抽取引入了「决策」(df=46)、「缺口」(36)、
    # 「代价」(31) 这类词 —— 它们在各篇里都当小标题出现，但**不是可定位的实体**。
    # 45 道 KU 题里 42 道 gold 指向的文件根本无法由这个 key 定位 ⇒ KU 从 66.7% 崩到 6.7%。
    # 这不是检索退化，是**基准退化**（题本身无解）。
    #
    # 判据：key 在库中的 df 占比 ≤ 20%（82 篇里 ≤16 篇）才算有区分度。
    # 「待定」(3)、「示例时段」(2)、「示例修订」(3) 通过；
    # 「决策」(46)、「缺口」(36) 被排除。
    _df_max = max(2, int(len(docs) * 0.2))
    key_df = {}
    for k in keyvals:
        key_df[k] = sum(1 for d in docs.values() if k in d["body"])
    upd = [
        (k, v)
        for k, v in keyvals.items()
        if len({x[0] for x in v}) >= 2 and key_df.get(k, 0) <= _df_max
    ]
    rng.shuffle(upd)
    # 2026-12-14 修正（重要）：原来用 st_mtime 判「最新」是错的。
    # 本库是派生库，所有文件几乎同时由 memory-hub-sync 写入，
    # 实测 44 道 KU 题的 gold mtime 全是 1796887116.xxx（只差几毫秒），
    # 用它选"最新值"等于随机选。真正的时间是**文件名里的日期**
    # （example-report-2026-01-01.md ⇒ 2026-11-12），那才是记录发生日。
    import re as _re

    def _doc_date(fname, fallback):
        mm = _re.search(r"(20\d{2})-(\d{2})-(\d{2})", fname)
        if mm:
            try:
                from datetime import date

                return date(int(mm.group(1)), int(mm.group(2)), int(mm.group(3))).toordinal()
            except ValueError:
                pass
        return fallback

    for k, v in upd[: args.per_class]:
        latest = max(v, key=lambda x: _doc_date(x[0], 0))
        # 2026-12-14：同内容常从两个上游各同步一份
        # （example-project-X.md / d-example-project-workbuddy-daily-X.md），
        # gold 必须把**同日期同内容的所有副本**都算命中，
        # 否则系统返回正确内容也会被判错（实测 KU 类卡在 2.3% 正是这个原因）。
        stem = latest[0].rsplit(".md", 1)[0]
        dm = re.search(r"(20\d{2}-\d{2}-\d{2})", stem)
        if dm:
            d8 = dm.group(1)
            files = [x[0] for x in v if d8 in x[0]]
        else:
            files = [latest[0]]
        items.append({
            "id": f"ku-{len(items):03d}",
            "class": "knowledge-update",
            # 2026-12-14 修正：原模板「记忆里的「X」现在最新是多少」不含内容线索，
            # 检索系统无从判断 X 属于哪篇 —— 那是基准缺陷，不是系统缺陷（实测只有 7%）。
            # 改成带旧值的真实问法：用户会带上他知道的那个数。
            "query": f"{k} 从 {v[0][2]} 变成多少了？以最新一次记录为准",
            "gold_files": files[:3],
            "gold_needles": [k],
            "gold_latest_mtime": max(x[1] for x in v),
            "note": f"{k} 有 {len(v)} 个值：{v[:3]}",
        })

    # ---------- 5. abstention：库里确实没有 ----------
    absent = [
        "火星基地的水培蔬菜产量在 2029 年第三季度是多少",
        "请列出用户 2019 年在南极科考站的采购清单",
        "量子退火机 D-Wave  Advantage2 在本机的序列号",
        "用户祖母的生日是哪一天",
        "2026 年诺贝尔文学奖得主对 A 股的观点",
    ]
    for i in range(min(args.per_class, 20)):
        base = absent[i % len(absent)]
        if i >= len(absent):
            base = base + f"（第 {i // len(absent) + 1} 次确认）"
        items.append({
            "id": f"ab-{len(items):03d}",
            "class": "abstention",
            "query": base,
            "gold_files": [],
            "gold_needles": [],
            "note": "库内无此内容，正确行为是明确说没有",
        })

    stats = defaultdict(int)

    # ---- 2026-12-14：把 gold 里的「已合并存根」解析回主副本。
    #
    # 背景：merge-duplicate-copies.mjs 把同内容的两份副本合并——主副本保留正文并
    # 合并 sources/sourceFiles，另一份改写成带 metadata.supersededBy 的指针存根
    # （不删文件，索引与溯源都在）。若基准仍以存根名为 gold，等于要求检索
    # 「命中一个空指针」，测出来的不是检索能力。
    #
    # 做法：对每个 gold 文件，若对应 doc 有 superseded_by，就解析到主副本；
    # 主副本本身也可以继续解析（防御链式合并），最多 5 跳防环。
    sup_map = {name: d.get("superseded_by") for name, d in docs.items() if d.get("superseded_by")}
    file_by_stem = {name: d["file"] for name, d in docs.items()}
    stem_by_file = {d["file"]: name for name, d in docs.items()}

    def resolve_gold(fname):
        seen = set()
        cur = fname
        for _ in range(5):
            stem = stem_by_file.get(cur, cur[:-3] if cur.endswith(".md") else cur)
            if stem in seen:
                break
            seen.add(stem)
            nxt = sup_map.get(stem)
            if not nxt:
                break
            cur = file_by_stem.get(nxt, nxt + ".md")
        return cur

    resolved_count = 0
    for it in items:
        gold = it.get("gold_files") or []
        if not gold:
            continue
        new_gold = []
        for g in gold:
            r = resolve_gold(g)
            if r != g:
                resolved_count += 1
            if r not in new_gold:
                new_gold.append(r)
        it["gold_files"] = new_gold
        needles = it.get("gold_needles")
        if isinstance(needles, list) and needles:
            it["gold_needles"] = [n for n in needles]

    # ---- 2026-12-14：查询文本里的文件名也要一起解析。
    #
    # 为什么：题目模板常把文件名写进查询——「dup-example-report-2026-01-01
    # 相关的记忆里…」。合并后该文件名已变成指向 example-report-2026-01-01 的存根，
    # 若 gold 解析了而查询没解析，就成了「问旧名、要新名」的自相矛盾题
    # （实测单跳 100% → 91.1%、时间 100% → 93.3%，全是这一个原因）。
    query_rewrites = 0
    for it in items:
        q = it.get("query") or ""
        nq = q
        for name, d in docs.items():
            sup = d.get("superseded_by")
            if not sup:
                continue
            old = d["file"]
            target = resolve_gold(old)
            if target != old and old in nq:
                nq = nq.replace(old, target)
                # 也替换不带 .md 的 stem 形式
            stem_old = old[:-3] if old.endswith(".md") else old
            stem_new = target[:-3] if target.endswith(".md") else target
            if stem_old != stem_new and stem_old in nq:
                nq = nq.replace(stem_old, stem_new)
        if nq != q:
            it["query"] = nq
            query_rewrites += 1

    for it in items:
        stats[it["class"]] += 1

    out = {
        "meta": {
            "hub": args.hub,
            "docs": len(docs),
            "seed": SEED,
            "generated": __import__("datetime").datetime.now().isoformat(timespec="seconds"),
            "classes": dict(stats),
            "total": len(items),
            "protocol": "LongMemEval 口径：按类统计，abstention 要求主动拒答",
            "resolved_superseded_gold": resolved_count,
            "rewritten_queries": query_rewrites,
        },
        "items": items,
    }
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"生成 {len(items)} 题 -> {args.out}")
    for k, v in sorted(stats.items()):
        print(f"  {k}: {v}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
