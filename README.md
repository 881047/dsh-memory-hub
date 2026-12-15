# DSH Memory Hub

**A long-term memory plugin for [DeepSeek Harness](https://deepseek.com) (DSH) — file-backed, zero-dependency, hybrid retrieval, LLM-friendly budgets.**

DSH is the primary consumer. Claude Code / Cursor / Codex / any MCP client can connect to the
same memory directory over stdio, sharing one library.

> **Status: 6.3.0** · MIT licensed · Node >= 22.19 (or 24) · DSH `^0.3.0-rc.1`

---

## What it does

A **file-backed memory library** (`MEMORY.md` index + one `.md` per entry + `.triggers.md` routing
table) that gets injected into your agent's prompts at three levels:

```
L0  always-on section   → library path + rules + resident entries (one-line summaries, ≤600 tokens)
L1  per-request context  → the top hits for the current message, index lines only (≤400 tokens, ≤3 entries)
L2  on-demand            → memory_recall returns full body text (≤2000 tokens per entry, ≤6000 total)
```

Plus two deeper layers:

```
L3  bi-temporal facts    → extractFacts() / extractLabels() + entity graph (personalized PageRank)
L4  procedural memory    → ```procedure``` blocks → memory_procedures / memory_write_procedure
```

### Tools (DSH plugin, 9)

| Tool | What |
|---|---|
| `memory_search` | Search — hit list + summary + per-hit lanes (no body) |
| `memory_recall` | Read body (by file / query / section / paging) |
| `memory_write` | Write a memory — **dry-run by default**, `confirm: true` to commit; auto-maintains index + triggers |
| `memory_health` | Runs workspace check scripts (`memory-check` / `memory-lint` / `memory-hub-sync --check`) |
| `memory_stats` | Hit statistics from `.memory-usage.json` (what's ever been hit, what never) |
| `memory_analytics` | Entity timeline / conclusion distribution (by code or keyword) |
| `memory_digest` | Extractive digest of a time range (reads source docs, keeps citations) |
| `memory_consolidate` | Human-triggered digest of a date range → `digest-*.md` |
| `memory_auto_consolidate` | Automatic episodic→semantic consolidation → `consolidated-*.md` + evidence chain |

### MCP server (8 tools, stdio, no SDK dependency)

`memory_search` · `memory_recall` · `memory_write` · `memory_stats` · `memory_facts` ·
`memory_procedures` · `memory_write_procedure` · `memory_auto_consolidate`

```powershell
node mcp/mcp-server.mjs          # MEMORY_HUB=<dir> to point at a library
```

---

## How retrieval works

```
query
 ├─ Lane A  trigger table  — terms of .triggers.md "when to read this"
 ├─ Lane B  index BM25F    — MEMORY.md title (3.0) + summary (1.5)
 ├─ Lane C  body BM25      — headings (2.0) + body (1.0), per-doc term cap 20
 ├─ Lane E  exact file name (full stem, boundary-checked)      ← precise intent
 ├─ Lane S  rare strong entity (df ≤ 8; case-sensitive + word boundary)
 ├─ Lane U  enumeration    — "what records about X exist" ⇒ all docs containing X
 ├─ Lane T  latest label   — "changed from A to how much?" ⇒ label match + file-date ranking
 ├─ Lane G  exact phrase (verbatim; count shown as "G整句")
 ├─ Lane F  fuzzy fallback (edit distance; only when exact yields 0 — count "F模糊")
 ├─ Lane D  wiki-link adjacency (1 hop)
 ├─ Lane D2 entity-graph personalized PageRank (doc↔shared-entity bipartite)
 └─ Lane H  semantic-near (char n-gram hashing vector; **disabled for "latest record" queries**)
        ↓ RRF fusion  (score = Σ 1/(rank + k), k = 1)
        ↓ type weight × time decay × file-date boost × large-doc penalty × digest penalty
        ↓ four gates: evidence quality / query coverage / entity gate / strong-entity coverage
        ↓ near-duplicate folding → MMR diversity → digest penalty
       hits
```

### The four gates ("don't invent a match")

1. **evidence quality** — must match one ≥4-char term, or two independent content terms
2. **query coverage** — hits must cover most content-term groups in the query
3. **entity gate** — the query must have a "pointer" (identifier / number / domain term / quote /
   long CJK phrase, or a rare short CJK phrase **only for change-intent queries**); otherwise
   any text match is rejected
4. **strong-entity coverage** — if the query names an entity (`SNAPSHOT_KEEP`, a 6-digit code,
   a long CJK phrase…), the document **must** contain it (case-sensitive + word-boundary)

**Gate exemptions**: E (file name), S (strong entity), U (enumeration), T (latest label) —
their signals are already hard evidence and would otherwise be killed by the coverage gate.
**H is disabled for `wantsLatest` queries** — it scores literal similarity, which *reverses* on
"from X to how much?" queries (the query carries the OLD value, so the old doc looks most similar).

### Diagnostics: every hit carries `lanes`

`memory_search` shows `命中来源: T + C` and a `laneCounts` line (A/B/C/D always; E/S/U/T/D2/H/G when non-zero).
So you can tell whether a hit came from an exact rule ("latest record", "enumeration") or from lexical luck.

---

## Install (DSH plugin)

The package is a **DSH bundle** (declarative `cordis.patch.yml` patch + `lib/index.js`).

```powershell
# 1) put this package somewhere and register it in your DSH profile's package.json
#    (or link it as a local dependency), e.g.
#      "dsh-memory-hub": "link:D:/path/to/dsh-memory-hub"

# 2) add it to the profile's dsh.profile.bundles list, then restart DSH
```

`cordis.patch.yml` inserts `id: memory-hub` with all tunable knobs (`rrfK`, `bm25K1`, budgets,
`enableUsageTracking`, …). `memoryDir: null` ⇒ auto-detect (`DSH_MEMORY_HUB_DIR`, `~/.dsh/memory`,
`<drive>/agent-memory/dsh`, …). See `lib/index.js` `memoryDir()` for the full resolution chain.

### Run the tests on the bundled synthetic library

The repo ships a **synthetic demo library** (`examples/demo-hub`, 12 fictional entries) so tests
run with no personal data:

```powershell
node examples/make-demo-hub.mjs                     # regenerate the demo hub
$env:DSH_MEMORY_HUB_DIR = (Resolve-Path .\examples\demo-hub)   # point tests at it
node test-plugin.mjs ; node lib\test-retrieval.mjs ; node lib\evidence-contract.test.mjs
node mcp\tests\mcp-stdio-probe.mjs ; node mcp\tests\multi-agent-stress-stdio.mjs
```

`examples/demo-hub` is generated; it is **not a real memory library**. Use your own path via
`DSH_MEMORY_HUB_DIR` (or `MEMORY_HUB` for the MCP server).

### Benchmarks

`bench/` is a LongMemEval-style fivet-class benchmark generator + scorer, **run against whatever
library you point it at**:

```powershell
python bench\build-bench.py --hub <your-library> --out bench\bench-longmemeval.json
node bench\score-bench.mjs --hub <your-library>      # Recall@5 per class
node bench\bench-ablate.mjs                          # per-lane ablation
node bench\bench-perf.mjs --rounds 7                 # median query latency
```

(The repo does **not** ship the author's benchmark dataset — `bench-longmemeval.json` is
generated from the demo hub by `build-bench.py`.)

---

## Real-world verified properties (design invariants the test suite locks)

- **Memory-write contract**: `memory_write` is dry-run unless `confirm === true`; index/triggers
  auto-maintained; `overwrite` strictly `=== true`; body content hash checked.
- **System messages do not trigger retrieval**: `agent/inbox/claimed` messages carry
  `message.source.kind` — only kinds carrying task content (`user`, `schedule`, `agent-message`,
  `team-message`) trigger a recall; state notices (`subagent-settled`, `tool-jobs`, `goal`,
  `tool-goal`, `user-approval`, `agent-instructions`, `runtime-context`, `skill-catalog`,
  `time-context`, `ptc-mode`) are skipped **and do not clear the existing L1**. Missing/unknown
  `source` ⇒ fail-open (treat as user input).
- **Concurrency**: store load is single-flight (`store.loading` promise); BM25/semantic/entity
  indexes are cached per store fingerprint; `dfOf` memoized; entity-gate result cached per query.
- **Runtime**: single query ~14 ms (5-round median) on a 12-doc demo / varies with library size;
  index build is ~250 ms cold, once per session.
- **MCP write safety**: file lock with owner + heartbeat; `confirm` / `overwrite` strict booleans;
  `sources: [dsh]` so sync tools don't treat the entry as an orphan; YAML scalar escaping.

---

## Repository layout

```
lib/
  index.js            DSH plugin entry (9 tools + L0/L1 + store/cache + events)
  retrieval.mjs       12 lanes + RRF + four gates + MMR + budgets
  evidence.mjs        evidence-quality gate: 9 pure functions
  semantic-hash.mjs   Lane H char n-gram hashing vectors
  hybrid-vectors.mjs  interface where a real embedding model would plug in
  temporal-facts.mjs  bi-temporal facts + extractLabels + procedure memory
  entity-graph.mjs    doc↔entity bipartite + personalized PageRank
  consolidation.mjs   episodic→semantic consolidation
  analytics.mjs       entity timeline / conclusion distribution
  digest.mjs          extractive digest
  fake-ctx.mjs        test harness (fake Cordis ctx)
  test-*.mjs          standalone test scripts (no test framework)
mcp/
  mcp-server.mjs      stdio MCP server (8 tools)
  tests/              stdio probes (no SDK needed) + SDK-based e2e
bench/                benchmark generator (build-bench.py) + scorer + ablation + perf
examples/
  make-demo-hub.mjs   synthetic demo library generator
  demo-hub/           generated synthetic demo library (12 entries)
test-*.mjs            regression tests (run directly with node)
```

---

## Key design decisions (and what was learned the hard way)

### 1. Character n-gram hashing as a stand-in for embeddings

No local embedding model / no API embeddings ⇒ Lane H uses **char n-gram + feature hashing
(Hashing Trick) + L2 normalize + cosine**. It is not a fake vector: it handles word-order change
and near-spelling. It does **not** understand synonyms (`盈利` vs `利润`) — `hybrid-vectors.mjs`
keeps the interface for a real embedding model.

### 2. Case sensitivity & word boundary in entity matching

`COM` must not match `communication`, `Script` not `description`, `Line` not `pipeline`.
Entity coverage uses **original-case + word-boundary** matching; if the token has no original-case
occurrence in the corpus (`rawDfOf = 0`), fall back to case-insensitive.

### 3. Aggregation by rank, not magnitude (RRF, k=1)

Different lanes score on incompatible scales; RRF is rank-only. k=1 fits small libraries better
than the classic 60.

### 4. Exhaustive queries need a different abstraction (Lane U)

"what records exist about X" wants the **set** of docs mentioning X, not the top-k by relevance.
Lane U only activates on enumeration phrasing (有哪些 / 所有 / 全部 / 分别 / 罗列…).

### 5. Latest-value queries need time ranking, not lexical similarity (Lane T)

`label: value` facts extracted from lines (`- label: body` and inline `label: number`), matched by
label, then **ranked by file-name date** — not by a 30-day decay (the answer is "the newest
record", not "the most recent within N days"). Same-day duplicates share the rank.

### 6. System-injected messages are not user requests (6.3)

`agent/inbox/claimed` fires for **every** message, including `subagent-settled` notices and
`goal_complete` recaps. A measured sample showed these dominated hit statistics and could
**overwrite** the L1 computed from the actual user message. Filter by `message.source.kind`;
fail-open on missing source.

### 7. Budget discipline

L0 (≤600 tokens) / L1 (≤400 tokens) / L2 (≤2000 per doc, ≤6000 total) are hard caps;
`estimateTokens` counts CJK (incl. full-width punctuation, kana, hangul) as 1 token/char, ASCII
as ~4 chars/token. Truncation is stated explicitly (`已省略 N 篇`, section lists).

---

## Limitations (honest)

1. **No real synonym semantics** — hash n-gram only lexical-near; synonyms need real embedding.
2. **H is disabled on `wantsLatest` queries** by design (see above); it remains available elsewhere.
3. **Benchmark is synthetic/self-generated** — `build-bench.py` derives gold from the library
   structure; it measures retrieval, not whether a memory is useful.
4. **Entity-gate thresholds** were tuned on one real library; recalibrate for your library size
   (`bench/build-bench.py` + `bench/score-bench.mjs` are the tooling).
5. **`memory_health`** depends on workspace-level scripts (`memory-check.mjs`, `memory-lint.mjs`,
   `memory-hub-sync.mjs`) that are **not shipped** in this repo; the tool reports a clear
   "找不到 …" message when they're absent.
6. **No embedding provider integration**; `hybrid-vectors.mjs` is an interface shell.

---

## License

MIT — see [LICENSE](LICENSE).
