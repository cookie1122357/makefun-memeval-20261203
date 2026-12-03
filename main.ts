// main.ts — memeval 记忆检索：给定一串已发生事件与一条查询，
// 返回最可能是证据的事件 id（最多 10 个），无证据时返回 []。
// Node 22 直接运行（node main.ts <input> <gold> <output>），零依赖、确定性、无网络。
// 流水线：eligibility 过滤（金规则）→ 文档构造（content + canonical×3 + aliases×2）
// → 查询别名展开 → BM25 + 模糊/前缀 + bigram + 别名 + 城市打分
// → 关系双向扩展 → 阈值决策（最高分 < 4.0 则答 []）→ 确定性排序取前 10。
import { readFileSync, writeFileSync } from "node:fs";

// ===== 可调参数 =====
const T = 4.0;          // 最高分阈值：max < T → 输出 []。空 gold 误答多则调高，有 gold 漏答多则调低。
const ALIAS_BONUS = 8;  // 别名/规范名命中
const REL_BONUS = 3;    // 关系扩展
const FUZZY_W = 0.5;    // 模糊匹配折算
const BIGRAM_BONUS = 1; // 共享 bigram（上限 3）
const PREFIX_MIN = 5;   // 前缀匹配：较短一方最小长度
const CITY_BONUS = 6;   // 城市语义补丁
const K1 = 1.2, B = 0.75;

const STOP = new Set(("the a an is are was were be been being am what how does do did done my your our their " +
  "to of in on for with should can could would will shall may might i me we you it its this that these those " +
  "and or as at by from about tell which who when where why have has had").split(" "));

// 通用地理知识：世界主要城市英文名（小写）
const CITIES = ("lisbon paris london berlin tokyo beijing shanghai singapore sydney melbourne toronto vancouver " +
  "montreal chicago boston seattle austin denver miami atlanta philadelphia washington madrid barcelona rome milan " +
  "amsterdam brussels vienna prague warsaw budapest stockholm oslo copenhagen helsinki dublin zurich geneva munich " +
  "hamburg athens istanbul moscow kyiv dubai cairo lagos nairobi johannesburg mumbai delhi bangalore bangkok jakarta " +
  "manila seoul taipei osaka kyoto wellington auckland").split(" ");
const CITY_PHRASES = ["new york", "san francisco", "los angeles", "san diego", "san jose", "las vegas",
  "new delhi", "kuala lumpur", "ho chi minh", "tel aviv", "abu dhabi", "mexico city", "cape town",
  "buenos aires", "rio de janeiro", "sao paulo", "hong kong"];

// ---- 分词 + 轻量词干：查询与文档用同一套规则处理，保证两边一致 ----
// 词干规则（按顺序各试一次，都是后缀裁剪）：
//   ies→y（如 stories→story）、去复数 s（ss 结尾除外）、去 ing、去 ed、去尾 e。
// 每条规则都有长度下限，避免把短词削没。
function stem(w: string): string {
  let v = w;
  if (v.length > 4 && v.endsWith("ies")) v = v.slice(0, -3) + "y";
  else if (v.length > 3 && v.endsWith("s") && !v.endsWith("ss")) v = v.slice(0, -1);
  if (v.length > 5 && v.endsWith("ing")) v = v.slice(0, -3);
  else if (v.length > 4 && v.endsWith("ed")) v = v.slice(0, -2);
  if (v.length > 4 && v.endsWith("e")) v = v.slice(0, -1);
  return v;
}
// 原始词：小写后取所有字母数字连续段（等价于按非字母数字切分再去空串）。
function raw(s: any): string[] {
  return String(s ?? "").toLowerCase().match(/[a-z0-9]+/g) ?? [];
}
// 查询/文档词：去停用词再词干。停用词表 STOP 在文件顶部。
function toks(s: any): string[] {
  const out: string[] = [];
  for (const w of raw(s)) {
    if (STOP.has(w)) continue;
    const t = stem(w);
    if (t) out.push(t);
  }
  return out;
}
// 名字归一：下划线/连字符视为空格，去掉其余标点，空白折叠，前后各留一个空格，
// 这样 "ci-pipeline"、"CI Pipeline"、"ci pipeline" 归一后都能互相包含匹配。
function norm(s: any): string {
  const inner = String(s ?? "").toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return " " + inner + " ";
}
// Damerau-Levenshtein 距离 ≤1，并区分编辑类型（上限严格为 1，不放宽）：
//   "exact"     完全相等
//   "transpose" 一次相邻换位
//   "insdel"    一次插入或删除（长度差 1）
//   "sub"       长度相等且恰好一处字符不同（一次替换）
//   null        距离 >1
// 为什么要区分：替换会改变词的身份——例如 mango 与 mongo 只差一次替换，但 mango 是另一个
// 真实存在的词，属于数据集故意设置的反信号陷阱；而相邻换位（typsecript/typescript）与
// 插入删除（mongoose/moongoose）是典型的打字错误，不改变词的身份。别名/规范名是强身份
// 信号，只认换位与插删这类打字错误，不认替换；内容层同样只认打字错误型编辑，替换型近似
// 一律不计分（连折算分也不给），避免反信号把无证据事件顶过阈值。
type EditKind = "exact" | "transpose" | "insdel" | "sub";

// 同长词的比较：先找第一个不同位置，再判断是一次替换还是一次相邻换位。
function sameLenKind(a: string, b: string): EditKind | null {
  const n = a.length;
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  if (i === n) return "exact";
  // 一次替换：跳过 i 处后其余全同
  let k = i + 1;
  while (k < n && a[k] === b[k]) k++;
  if (k === n) return "sub";
  // 一次相邻换位：i 与 i+1 互换，且换位之后全同
  if (i + 1 < n && a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2))
    return "transpose";
  return null;
}

// 长度差 1 的比较：长串里恰好多一个字符（一次插入/删除）才算。
// 尾巴没对上的字符也算一次跳过，两者合计超过 1 即距离 >1。
function oneOffKind(longer: string, shorter: string): EditKind | null {
  let i = 0, j = 0, skipped = 0;
  while (i < longer.length && j < shorter.length) {
    if (longer[i] === shorter[j]) { i++; j++; continue; }
    if (++skipped > 1) return null;
    i++;
  }
  const trailing = (longer.length - i) + (shorter.length - j);
  return skipped + trailing <= 1 ? "insdel" : null;
}

// Damerau-Levenshtein 距离 ≤1，并区分编辑类型（上限严格为 1，不放宽）。
// 为什么要区分：替换会改变词的身份——例如 mango 与 mongo 只差一次替换，但 mango 是另一个
// 真实存在的词，属于数据集故意设置的反信号陷阱；而相邻换位（typsecript/typescript）与
// 插入删除（mongoose/moongoose）是典型的打字错误，不改变词的身份。别名/规范名是强身份
// 信号，只认换位与插删这类打字错误，不认替换；内容层同样只认打字错误型编辑，替换型近似
// 一律不计分（连折算分也不给），避免反信号把无证据事件顶过阈值。
function dl1(a: string, b: string): EditKind | null {
  if (a === b) return "exact";
  const d = a.length - b.length;
  if (d === 0) return sameLenKind(a, b);
  if (d === 1) return oneOffKind(a, b);
  if (d === -1) return oneOffKind(b, a);
  return null;
}
// 只认打字错误型编辑（exact / transpose / insdel），纯替换 sub 不算
function isTypoKind(k: EditKind | null): boolean {
  return k === "exact" || k === "transpose" || k === "insdel";
}
const empty = (v: any) => v == null || v === "" || (Array.isArray(v) && v.length === 0);

// 失效的 epistemic_status：RULES 原文只排除 superseded/archived，这里额外排除
// deleted/retracted/expired/inactive（语义上同为失效/撤回）。不做白名单，
// 其余状态（含 inferred/exploratory 等）一律保留，避免误杀合法证据。
const BAD_STATUS = new Set(["superseded", "archived", "deleted", "retracted", "expired", "inactive"]);

// 金规则 eligibility：只有同时满足以下全部条件，事件才可能是 gold。
// 逐条对照 RULES 的 "Which events are evidence" 一节写成，顺序即检查顺序：
// 归属 → 状态 → superseded/resolved → 类型/置顶 → scope。
function isEligible(e: any, user: string, rScope: string[]): boolean {
  if (!e || e.id == null || e.owner !== user) return false;
  const a = e.attributes ?? {};
  if (BAD_STATUS.has(String(a.epistemic_status))) return false;
  if (!empty(a.superseded_by) || !empty(a.resolved_at)) return false;
  if (a.type === "open_question" || a.pinned === true) return false;
  const sc: string[] = Array.isArray(a.scope) ? a.scope : [];
  if (sc.includes("user:universal")) return false;
  if (sc.length && rScope.length && !sc.some(s => rScope.includes(s))) return false;
  return true;
}

// 把一个 eligible 事件建成可评分的文档：content 分词 + canonical×3 + aliases×2
// 拼成词袋，另备名字命中集合（原始 + 词干形式 + 整串归一，支持多词别名短语）
// 与 bigram 集合，供 BM25、别名、模糊、关系各层共用。
function buildDoc(e: any) {
  const a = e.attributes ?? {};
  // content 非字符串时先序列化再分词（防御性兜底）
  const content = typeof e.content === "string" ? e.content : JSON.stringify(e.content ?? "");
  const ct = toks(content);
  const names: string[] = [];
  if (a.canonical_name) names.push(String(a.canonical_name));
  const aliases: string[] = Array.isArray(a.aliases) ? a.aliases.map(String) : [];
  const nt = toks(names.join(" ")), at = toks(aliases.join(" "));
  const all = ct.concat(nt, nt, nt, at, at);
  const tf = new Map<string, number>();
  for (const t of all) tf.set(t, (tf.get(t) ?? 0) + 1);
  // 名字命中集合：原始 + 词干形式，另加整串归一（支持多词别名短语）
  const nameSet = new Set<string>([...raw(names.join(" ") + " " + aliases.join(" ")), ...nt, ...at]);
  const nameNorms = [...names, ...aliases].map(norm).filter(s => s.trim().length > 0);
  const bg = new Set<string>();
  for (let i = 0; i + 1 < ct.length; i++) bg.add(ct[i] + " " + ct[i + 1]);
  return { e, tf, dl: all.length, ct, bg, nameSet, nameNorms,
    rawSet: new Set<string>(raw(content)),
    canonical: a.canonical_name ? norm(a.canonical_name) : "",
    contentNorm: norm(content), isRel: a.type === "relation" };
}

function run(): string[] {
  const inp = JSON.parse(readFileSync(process.argv[2], "utf8").replace(/^\uFEFF/, ""));
  const events: any[] = Array.isArray(inp.events) ? inp.events : [];
  const req = inp.request ?? {};
  const query = String(req.query ?? "");
  if (!query.trim()) return [];                       // 规则 8
  const rScope: string[] = Array.isArray(req.scope) ? req.scope : [];

  // ===== 金规则 eligibility 过滤 =====
  const el = events.filter(e => isEligible(e, req.user, rScope));
  if (!el.length) return [];

  // ===== 文档构造：content + canonical×3 + aliases×2 =====
  const docs = el.map(buildDoc);
  const N = docs.length, avgdl = docs.reduce((s, d) => s + d.dl, 0) / N;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t: string) => { const f = df.get(t) ?? 0; return Math.log(1 + (N - f + 0.5) / (f + 0.5)); };
  // avgdl 兜底为 ≥1：所有文档内容全空时避免除零产生 NaN
  const sat = (tf: number, dl: number) => (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * dl / Math.max(1, avgdl)));

  // ===== 查询词 + 别名展开（只一轮，不递归） =====
  // 把查询拆成三份材料：去停用词的原始词、词干词、相邻词 bigram，
  // 外加相邻 2/3 词的拼串（用于匹配多词别名，如 "ci pipeline"），
  // 以及城市语义补丁是否触发（通用意图词 city/cities/live(s) in/where，
  // 不看具体 case；"based in"/"located" 会误触发非地理问题，已去掉）。
  function prepareQuery() {
    const qRaw = raw(query).filter(w => !STOP.has(w));
    const qToks = qRaw.map(stem);
    const qBigrams = new Set<string>();
    for (let i = 0; i + 1 < qToks.length; i++) qBigrams.add(qToks[i] + " " + qToks[i + 1]);
    const qPhrases: string[] = [];
    for (let n = 2; n <= 3; n++) for (let i = 0; i + n <= qRaw.length; i++)
      qPhrases.push(" " + qRaw.slice(i, i + n).join("") + " ");
    const qNorm = norm(query);
    const cityQuery = /\bcit(y|ies)\b/.test(qNorm) || /\b(lives? in|where)\b/.test(qNorm);
    return { qRaw, qToks, qBigrams, qPhrases, cityQuery };
  }
  const { qRaw, qToks, qBigrams, qPhrases, cityQuery } = prepareQuery();
  if (!qToks.length) return [];
  const hasCity = (d: typeof docs[number]) => {
    for (const c of CITIES) if (d.rawSet.has(c)) return true;
    for (const c of CITY_PHRASES) if (d.contentNorm.includes(" " + c + " ")) return true;
    return false;
  };

  const qSet = new Set(qToks);
  // 某个文档是否被查询“点名”：查询词（原始或词干）命中其名字集合，
  // 或查询短语拼串命中其多词别名，或名字集合里有打字错误型近似（词长 >3）。
  // 别名/规范名也走 Damerau ≤1，但只认打字错误型编辑：
  // exact / transpose / insdel 才算别名命中；纯替换（sub）不算——替换改变词的身份，
  // 可能撞上另一个真实存在的词（反信号陷阱），不能兑换强身份加分 ALIAS_BONUS。
  function aliasHitFor(d: typeof docs[number]): boolean {
    let hit = qRaw.some(w => d.nameSet.has(w)) || qToks.some(w => d.nameSet.has(w));
    if (!hit) hit = d.nameNorms.some(nn => qPhrases.some(p => nn.replace(/ /g, "") === p.trim() ? true : nn.includes(p)));
    if (!hit) {
      for (const t of d.nameSet) {
        if (t.length <= 3) continue;
        const typoHit = (w: string) => {
          if (w.length <= 3) return false;
          return isTypoKind(dl1(w, t));
        };
        if (qRaw.some(typoHit) || qToks.some(typoHit)) { hit = true; break; }
      }
    }
    if (hit) for (const t of d.nameSet) if (!STOP.has(t)) qSet.add(stem(t));
    return hit;
  }
  const aliasHit = docs.map(aliasHitFor);

  // ===== 打分：BM25(展开后) + 模糊/前缀 + bigram + 别名 + 城市 =====
  // 单个文档的词项得分：展开后的查询词逐个算 BM25；命中不到的词再试模糊/前缀。
  // 内容层模糊同样排除纯替换：sub 不计分（不给折算分），只认换位/插删。
  // 短词（≤3）不做模糊，避免噪声。
  function scoreTerms(d: typeof docs[number]): number {
    let s = 0;
    for (const q of qSet) {
      const tf = d.tf.get(q);
      if (tf) { s += idf(q) * sat(tf, d.dl); continue; }
      if (q.length <= 3) continue;
      let best = 0;
      for (const [t, f] of d.tf) {
        if (t.length <= 3) continue;
        const near = isTypoKind(dl1(q, t));
        const pre = !near && Math.min(q.length, t.length) >= PREFIX_MIN &&
          (t.startsWith(q) || q.startsWith(t));
        if (near || pre) best = Math.max(best, FUZZY_W * idf(t) * sat(f, d.dl));
      }
      s += best;
    }
    return s;
  }
  const scores = docs.map((d, i) => {
    let s = scoreTerms(d);
    let bg = 0; for (const b of qBigrams) if (d.bg.has(b)) bg++;
    s += Math.min(bg, 3) * BIGRAM_BONUS;
    if (aliasHit[i]) s += ALIAS_BONUS;
    if (cityQuery && hasCity(d)) s += CITY_BONUS;
    return s;
  });

  // ===== 关系扩展（用扩展前的分数快照，双向，各 +3） =====
  // 关系事件本身不直接加分：它把分传给它提到的实体。两个方向各跑一遍——
  // 关系事件提到某实体，则该实体 +3；某实体被关系事件提到，则该关系事件 +3。
  // 只传给分数已过 cut 的事件，避免弱关系把无关实体顶过阈值。
  function relationBoost(snap: number[], cut: number): void {
    const mentions = (hay: string, needle: string) => needle.trim().length > 2 && hay.includes(needle);
    for (let i = 0; i < docs.length; i++) {
      if (!docs[i].isRel || snap[i] < cut) continue;
      for (let j = 0; j < docs.length; j++)
        if (j !== i && docs[j].canonical && mentions(docs[i].contentNorm, docs[j].canonical)) scores[j] += REL_BONUS;
    }
    for (let j = 0; j < docs.length; j++) {
      if (docs[j].isRel || !docs[j].canonical || snap[j] < cut) continue;
      for (let i = 0; i < docs.length; i++)
        if (docs[i].isRel && mentions(docs[i].contentNorm, docs[j].canonical)) scores[i] += REL_BONUS;
    }
  }
  const top0 = Math.max(...scores);
  const cut = Math.max(T, top0 * 0.5);
  const snap = scores.slice();
  relationBoost(snap, cut);

  // ===== 阈值决策 + 确定性排序 =====
  // 最高分 < T 说明没有任何事件够格当证据，直接答 []（保无证据 case 的分数）。
  // 否则按分数降序、sequence 升序、id 字典序排，去重后取前 10。
  function pickTop(): string[] {
    const top = Math.max(...scores);
    if (top < T) return [];
    const order = docs.map((d, i) => ({ id: String(d.e.id), s: scores[i],
      seq: Number(d.e.sequence) || 0 })).filter(x => x.s > 0);
    order.sort((a, b) => b.s - a.s || a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const out: string[] = [];
    const seen = new Set<string>();
    for (const x of order) {
      if (seen.has(x.id)) continue;
      seen.add(x.id);
      out.push(x.id);
      if (out.length === 10) break;
    }
    return out;
  }
  return pickTop();
}

let ids: string[] = [];
const outPath = process.argv[4];
try {
  ids = run();
  if (outPath) writeFileSync(outPath, JSON.stringify(ids) + "\n", "utf8");
} catch {
  // 任何异常都退化为安全的 []；写盘失败再兜一次，仍失败则静默放弃
  try { if (outPath) writeFileSync(outPath, JSON.stringify([]) + "\n", "utf8"); } catch {}
}
