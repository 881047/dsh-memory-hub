// test-digest.mjs — memory_digest 的纯函数测试（v3.13）
import { buildDigest } from "./lib/digest.mjs";

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log("  ok  " + name);
  } else {
    fail++;
    console.log("  FAIL " + name + (detail ? " — " + detail : ""));
  }
}

const meta = new Map([
  ["a.md", { lastVerified: "2026-12-02" }],
  ["b.md", { lastVerified: "2026-12-02" }],
  ["c.md", { lastVerified: "2026-11-20" }],
]);

const docs = [
  {
    id: "a.md",
    body: "# 2026-12-02\n\n600000 通过，仓位 12%。\n600001 否决。\n今天天气不错。\n",
  },
  {
    id: "b.md",
    body: "600000 通过，仓位 12%。\n", // 双上游逐字副本
  },
  { id: "c.md", body: "# 2026-11-20\n600010 观察。\n" },
];

const d = buildDigest(docs, meta, { days: 7, limit: 30 });

check("范围从库内最新日期倒推 7 天", d.from === "2026-11-26" && d.to === "2026-12-02", `${d.from} → ${d.to}`);
check("排除范围外文档", !d.items.some((x) => x.date === "2026-11-20"), JSON.stringify(d.items.map((x) => x.date)));
check("逐字重复句去重", d.items.filter((x) => x.sentence.includes("600000")).length === 1, JSON.stringify(d.items));
check("信息密度低的句子不入选", !d.items.some((x) => x.sentence.includes("天气")));
check("代码与结论被计入", d.topCodes.some((x) => x.code === "600000") && d.decisions.some((x) => x.term === "通过"), JSON.stringify(d));
check("来源文档保留", d.items.every((x) => x.doc && x.date), JSON.stringify(d.items));
check("按日期倒序", d.items[0].date === "2026-12-02", JSON.stringify(d.items.map((x) => x.date)));

const wide = buildDigest(docs, meta, { from: "2026-11-01", to: "2026-12-31", limit: 30 });
check("显式范围包含 11-20", wide.items.some((x) => x.date === "2026-11-20"), JSON.stringify(wide.items.map((x) => x.date)));

const scoped = buildDigest(docs, meta, { days: 7, entity: "600001", limit: 30 });
check("entity 过滤只留相关句", scoped.items.length === 1 && scoped.items[0].sentence.includes("600001"), JSON.stringify(scoped.items));

const capped = buildDigest(docs, meta, { days: 7, perDay: 1, limit: 30 });
check("每天最多 1 条", capped.items.filter((x) => x.date === "2026-12-02").length === 1, JSON.stringify(capped.items));

const empty = buildDigest([{ id: "x.md", body: "# 2026-12-02\n\n无事发生。\n" }], meta, { days: 7 });
check("无事实句时 items 为空", empty.items.length === 0, JSON.stringify(empty));

const undated = buildDigest(
  [{ id: "u.md", body: "600000 通过，仓位 10%。\n" }],
  new Map([["u.md", { lastVerified: "2026-12-02" }]]),
  { days: 7 },
);
check("只有 lastVerified、没有事件日的文档不进摘要", undated.items.length === 0, JSON.stringify(undated));

check(
  "质量分与等级存在",
  typeof d.quality.score === "number" && ["A", "B", "C", "D"].includes(d.quality.grade),
  JSON.stringify(d.quality),
);

const low = buildDigest(
  [
    { id: "f.md", body: "# 2026-12-04\n\n600000 通过，仓位 10%。\n" },
    { id: "e1.md", body: "# 2026-12-04\n\n今天无事。\n" },
    { id: "e2.md", body: "# 2026-12-04\n\n正常开盘。\n" },
    { id: "e3.md", body: "# 2026-12-04\n\n收盘。\n" },
  ],
  new Map(),
  { days: 7 },
);
check("低覆盖率拉低质量分", low.quality.score < 60 && low.quality.coverage < 50, JSON.stringify(low.quality));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
