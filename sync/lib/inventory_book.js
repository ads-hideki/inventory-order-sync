// 月末棚卸表（会計資料）の元データを毎月 1 日の朝に記録する（2026-11-13〜）
//   ・毎月 1 日（日本時間）の最初の同期（8:30。月末の在庫が入った回）に、前月末の棚卸として inventoryBook/{YYYY-MM} に 1 件書く
//   ・画面（発注履歴の「📒 月末棚卸表」）がこれを読んで Excel にする。記録した数字は後から変わらない
//   ・12 ヶ月分を残す（それより古い月は消す）
//   ・載せる商品 = 画面に出している商品＋手動追加の商品＋非表示でも在庫か輸送中がある商品。
//     settings/inventoryBook.excludeFolders（既定 060＝組み合わせ商品、201〜204）の品番は載せない
//   ・区分 = teps-2 の商品マスタのグループ。「UF在庫」は上段、それ以外（事務所在庫・その他在庫）は下段「事務所」
//   ・在庫 = FBA / RSL / UF / 事務所 / 輸送中（生産中は含めない）。レート = settings/fx（毎朝 9:00 の TTM。1 日 8:30 時点では月末日の朝の値）
//     settings/inventoryBook.excludeCodes（既定 ADS044LA〜LE）の型番も載せない（2026-12-09 櫻井さん指示）
//   ・棚卸単価 = システムの単価（その商品の品番の発注テンプレートの単価）。
//       二重登録の商品（その品番に発注書のひな形が 2 つ以上あり、同じ型番の単価が違う。例: 081）は、
//       **円に直して安い方を毎月使う（固定。2026-12-09 櫻井さん指示）**。商品マスタの選択（invTpl）は使わなくなった
//       システムに単価が無い商品は settings/inventoryBook.prices（2026年10月末の棚卸表の単価）で補い、備考に出す。
//       それも無ければ **同じ品番の単価を使う**（アルファベット違いは同じ単価。2026-12-09 櫻井さん指示）:
//         旧色（Z 付き。ADS042ZD → ADS042D）は元の型番の単価 → 同じ品番の単価が 1 種類ならそれ → 複数ある時は決められないので「単価未登録」
//   ・取り直し: node sync.js --inventory-book=YYYY-MM（その時点の在庫で上書きする。1 日の同期が失敗した時だけ使う）
const KEEP_MONTHS = 12;
const DEFAULT_EXCLUDE = ["060", "201", "202", "203", "204"];   // 060=組み合わせ商品。201〜204 は 2026-12-09 櫻井さん指示で除外
const DEFAULT_EXCLUDE_CODES = ["ADS044LA", "ADS044LB", "ADS044LC", "ADS044LD", "ADS044LE", "ADS059G", "ADS059H", "ADS088A_1"];   // 059G・H = 4個入り×2 で売るので在庫を持たない（2026-12-09）

// 棚卸単価を決める関数を作る。tplDocs = templates の文書 [{id, data}]、acc = settings/inventoryBook.prices、fx = {RMB, USD}（円換算。安い方の比較用）
//   fixed = settings/inventoryBook.fixedPrices {型番: {p, cur}}。あれば「単価/円」の列をその値に固定する（行の y）。
//     「単価/元USD」の列はふつうどおり発注テンプレートの単価を出す（完成版と同じ見え方。例: 066A = 単価 213円・単価/円 220円。2026-12-10 櫻井さん指示）
export function makePricer(tplDocs, acc, fx, fixed) {
  const n = (v) => Number(v) || 0;
  const yen = (x) => x.p * (/USD|\$/i.test(x.cur) ? n(fx && fx.USD) || 150 : /円|JPY/i.test(x.cur) ? 1 : n(fx && fx.RMB) || 21);
  // base = その商品の品番の発注テンプレートの単価（システムの単価）。cand = その品番の発注書ひな形ごとの単価 {型番: [{id: po:品番:キー, p, cur}]}
  //   ほかの品番のテンプレートに載っている分は見ない（044 の型番が 045 のテンプレートにも載っているが、二重登録ではない）
  const base = {}, cand = {};
  for (const d of tplDocs) {
    const t = d.data, own = (c) => ((c || "").match(/ADS(\d{3})/i) || [])[1] === d.id;
    for (const it of t.items || []) if (it && own(it.code) && Number(it.price) > 0) base[it.code] = { p: Number(it.price), cur: t.cur || "" };
    const pos = Array.isArray(t.poTpls) && t.poTpls.length ? t.poTpls : t.poTpl && t.poTpl.name ? [{ key: "", ...t.poTpl }] : [];
    for (const x of pos) for (const [c, p] of Object.entries(x.prices || {})) if (own(c) && Number(p) > 0) (cand[c] = cand[c] || []).push({ id: `po:${d.id}:${x.key || ""}`, p: Number(p), cur: x.cur || t.cur || "" });
  }
  const own1 = (c) => {
    const cs = cand[c] || [], dup = new Set(cs.map((x) => x.p + "|" + x.cur)).size > 1;
    if (dup) { const lo = cs.slice().sort((a, b) => yen(a) - yen(b))[0]; return { p: lo.p, cur: lo.cur, b: "ひな形が複数で単価が違う（安い方を採用）" }; }
    const hit = base[c] || cs[0];
    if (hit) return { p: hit.p, cur: hit.cur, b: "" };
    const a = acc && acc[c] && n(acc[c].p) > 0 ? acc[c] : null;
    return a ? { p: n(a.p), cur: a.cur || "", b: "システムに単価なし（10月末の棚卸表の単価）" } : null;
  };
  // 同じ品番の単価（自分の単価が無い時）
  const known = () => [...new Set([...Object.keys(base), ...Object.keys(cand), ...Object.keys(acc || {})])];
  let byFolder = null;
  return (c) => {
    const fxd = fixed && fixed[c] && n(fixed[c].p) > 0 ? fixed[c] : null;
    if (fxd) { const o = own1(c); return o ? { p: o.p, cur: o.cur, b: "単価/円を固定", y: n(fxd.p) } : { p: n(fxd.p), cur: fxd.cur || "円", b: "単価/円を固定", y: n(fxd.p) }; }
    const me = own1(c); if (me) return me;
    const f = (c.match(/ADS(\d{3})/i) || [])[1]; if (!f) return { p: 0, cur: "", b: "単価未登録" };
    const z = c.match(/^(ADS\d{3})Z([A-Z])/i);   // 旧色: ADS042ZD → ADS042D
    if (z) { const o = own1((z[1] + z[2]).toUpperCase()); if (o) return { p: o.p, cur: o.cur, b: `同じ品番の単価（${(z[1] + z[2]).toUpperCase()}）` }; }
    if (!byFolder) { byFolder = {}; for (const k of known()) { const kf = (k.match(/ADS(\d{3})/i) || [])[1], o = kf && own1(k); if (o) (byFolder[kf] = byFolder[kf] || []).push(o); } }
    const sib = byFolder[f] || [], kinds = [...new Set(sib.map((x) => x.p + "|" + x.cur))];
    if (kinds.length === 1) return { p: sib[0].p, cur: sib[0].cur, b: "同じ品番の単価" };
    return { p: 0, cur: "", b: kinds.length ? "単価未登録（同じ品番に単価が複数あり決められない）" : "単価未登録" };
  };
}

const pad = (n) => String(n).padStart(2, "0");
const ym = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;

// jst = 日本時間に 9 時間ずらした Date。force = "YYYY-MM"（取り直し）
export async function recordInventoryBook(db, { products, groups, policy, snap, jst, force }) {
  const prev = new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth() - 1, 1));
  const month = force || ym(prev);
  if (!/^\d{4}-\d{2}$/.test(month)) throw new Error(`月の指定が正しくありません: ${month}`);
  const ref = db.collection("inventoryBook").doc(month);
  if (!force && (jst.getUTCDate() !== 1 || (await ref.get()).exists)) return null;   // 1 日の最初の回だけ

  const cfg = (await db.collection("settings").doc("inventoryBook").get()).data() || {};
  const n = (v) => Number(v) || 0;
  const acc = cfg.prices || {};
  const exclude = new Set(Array.isArray(cfg.excludeFolders) ? cfg.excludeFolders : DEFAULT_EXCLUDE);
  const excludeCodes = new Set(Array.isArray(cfg.excludeCodes) ? cfg.excludeCodes : DEFAULT_EXCLUDE_CODES);
  const fx = (await db.collection("settings").doc("fx").get()).data() || {};
  // 棚卸単価を決める: 二重登録（ひな形が複数で単価が違う）は安い方 → 発注テンプレートの単価 → ひな形の単価 → 10月末の棚卸表 → 同じ品番の単価 → 未登録
  const priceOf = makePricer((await db.collection("templates").get()).docs.map((d) => ({ id: d.id, data: d.data() })), acc, fx, cfg.fixedPrices);

  const list = products.map((p) => ({ ...p }));
  const have = new Set(list.map((p) => p.code));
  for (const [code, d] of Object.entries((snap && snap.items) || {})) if (d && d.manual && !have.has(code)) list.push({ ...d, code });
  const rows = [];
  for (const p of list) {
    const c = p.code, f = (c.match(/ADS(\d{3})/i) || [])[1] || "";
    if (!f || exclude.has(f) || excludeCodes.has(c)) continue;
    const qty = n(p.fba) + n(p.rsl) + n(p.warehouse) + n(p.office) + n(p.transit);
    if (policy[c] && policy[c].hidden === true && qty === 0) continue;   // 非表示で在庫も無い商品は載せない
    const pr = priceOf(c);
    rows.push({ c, n: p.name || "", v: p.vari || "", fba: n(p.fba), rsl: n(p.rsl), uf: n(p.warehouse), of: n(p.office), tr: n(p.transit),
      p: pr.p, cur: pr.cur, b: pr.b, ...(pr.y ? { y: pr.y } : {}), s: (groups && groups[c] ? groups[c] : "UF在庫") === "UF在庫" ? 0 : 1 });
  }
  rows.sort((a, b) => a.s - b.s || (a.c < b.c ? -1 : 1));
  const [y, m] = month.split("-").map(Number);
  const date = `${month}-${pad(new Date(Date.UTC(y, m, 0)).getUTCDate())}`;   // 月末日
  await ref.set({ month, date, createdAt: new Date(), stockAsOf: jst.toISOString().slice(0, 10), forced: !!force,
    fx: { RMB: n(fx.RMB), USD: n(fx.USD), asOf: fx.asOf || "", source: fx.source || "" },
    count: rows.length, json: JSON.stringify(rows) });   // 行は 1 つの文字列にまとめる（読み取り 1 回・項目数の上限を避ける）
  // 12 ヶ月より前は消す
  const cut = ym(new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth() - KEEP_MONTHS, 1)));
  const old = await db.collection("inventoryBook").get(); let pruned = 0;
  for (const d of old.docs) if (/^\d{4}-\d{2}$/.test(d.id) && d.id < cut) { await d.ref.delete(); pruned++; }
  return { month, rows: rows.length, office: rows.filter((r) => r.s === 1).length, pruned };
}
