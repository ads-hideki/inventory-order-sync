// エスプリム（中国の代行会社）とのチャットから「到着・検品」の報告を拾う（判定だけ。通信・書き込みはしない）
//   ・AI は使わない。キーワードと「発注日＋品番3桁」で、発注管理の生産中（orders）に結び付ける
//   ・拾うのは 生産中 → 輸送中 の間（エスプリム到着予定／検品待ち／検品中／検品済）と、箱数・CBM・入数だけ。
//     発注・輸送中・お届け済みは発注管理の画面が正（発注確定・インボイス取込・追跡）なので、チャットからは拾わない
//   ・判定できなかった報告は捨てずに「未判定」に回す（辞書に呼び名を足すと次の回で拾い直す）
export const STAGES = ["生産中", "到着予定", "検品待ち", "検品中", "検品済"];
export const AT_ESPRIM = new Set(["検品待ち", "検品中", "検品済", "転送"]);   // エスプリムに現物がある状態（転送＝青島の工場から届いた分）
const UNIT = "個箱枚冊元円本日月年時分秒色点件名人回着袋足組台セ";       // 「135個」「960箱」などを品番と読まないため
const JP = "ぁ-んァ-ヶ一-龠";

// Chatwork の本文から、引用・宛先・添付の記法を取り除く（引用は二重計上になるので中身ごと捨てる）
export function cleanBody(body) {
  let s = String(body || ""), prev;
  // 引用は捨てる。ただし「【001 リクルートバッグ 追加発注】」の見出しだけは残す（返信の「納期：25日間」がどの品番かを知るため）
  do { prev = s; s = s.replace(/\[qt\]((?:(?!\[qt\])[\s\S])*?)\[\/qt\]/g, (_, inner) => "\n" + (inner.match(/【[^】]{0,40}】/g) || []).join("\n") + "\n"); } while (s !== prev);
  s = s.replace(/\[download:[^\]]*\][\s\S]*?\[\/download\]/g, " ")
    .replace(/\[(?:To|rp|qtmeta|piconname|picon|toall)[^\]]*\]/gi, " ")
    .replace(/\[\/?(?:info|title|code|hr|dtext[^\]]*|preview[^\]]*)\]/gi, "\n")
    .replace(/[①-⑳●■◆○・]/g, " ");   // ①〜⑳●■◆○・（NFKC で数字に化けて日付とつながるのを防ぐ）
  return s.normalize("NFKC");
}
const norm = (s) => String(s || "").normalize("NFKC").replace(/[\s　:：・\-_/()（）]/g, "").toUpperCase();
const pad = (n) => String(n).padStart(2, "0");
const addDays = (ymd, n) => { const d = new Date(ymd + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dayDiff = (a, b) => Math.round((new Date(a + "T00:00:00Z") - new Date(b + "T00:00:00Z")) / 86400000);

// 月日だけの日付に年を付ける（メッセージの日より limit 日以上先になるなら前年）
function withYear(m, d, msgDate, limit) {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return "";
  const y = Number(msgDate.slice(0, 4));
  const c = `${y}-${pad(m)}-${pad(d)}`;
  return dayDiff(c, msgDate) > limit ? `${y - 1}-${pad(m)}-${pad(d)}` : c;
}

// 「261006発注分」「10.8発注分」「9/16発注分」「0916発注分」→ 発注日。見つけた部分は行から取り除く
export function takeOrderDate(line, msgDate) {
  const m = line.match(/(?<!\d)(\d{6}|\d{4}|\d{1,2}\s?[./]\s?\d{1,2})\s*発注分?/);
  if (!m) return { date: "", rest: line, has: /発注分/.test(line) };
  const t = m[1].replace(/\s/g, ""); let date = "";
  if (t.length === 6 && !/[./]/.test(t)) { const c = `20${t.slice(0, 2)}-${t.slice(2, 4)}-${t.slice(4, 6)}`; if (!isNaN(new Date(c + "T00:00:00Z"))) date = c; }
  else if (t.length === 4 && !/[./]/.test(t)) date = withYear(+t.slice(0, 2), +t.slice(2, 4), msgDate, 7);
  else { const [a, b] = t.split(/[./]/); date = withYear(+a, +b, msgDate, 7); }
  return { date, rest: line.replace(m[0], " "), has: true };
}

// 状態のキーワード（強い順）。到着の「予定」は到着より先に見る
export function findStage(line) {
  if (/検品\s*(?:済|完了|終了|が?終わり)/.test(line)) return "検品済";
  if (/検品中/.test(line)) return "検品中";
  if (/(?:届く|到着(?:する)?)\s*(?:予定|見込)/.test(line)) return "到着予定";
  if (/到着済|届きました|到着(?:しました|致しました|いたしました)/.test(line)) return "検品待ち";
  return "";
}

// 品名の索引。products = {商品コード: {name, folder}} / aliases = {呼び名: 品番3桁}（辞書タブ）
export function buildIndex(products, aliases = {}) {
  const folders = new Set(), names = [];
  for (const [code, p] of Object.entries(products || {})) {
    const f = (p && p.folder) || (code.match(/ADS(\d{3})/i) || [])[1]; if (!f) continue;
    folders.add(f);
    const n = norm(p.name); if (n.length >= 4) names.push({ n, f, how: "品名" });
  }
  for (const [k, v] of Object.entries(aliases)) {
    const n = norm(k), f = String(v || "").replace(/\D/g, "").padStart(3, "0").slice(-3);
    if (n.length >= 2 && /^\d{3}$/.test(f)) { names.push({ n, f, how: "辞書" }); folders.add(f); }
  }
  // 同じ呼び名は1つにまとめる（辞書を優先）。長い呼び名から先に当てる
  const seen = new Map();
  for (const x of names) { const k = x.n + "|" + x.f; if (!seen.has(k) || x.how === "辞書") seen.set(k, x); }
  return { folders, names: [...seen.values()].sort((a, b) => b.n.length - a.n.length || (a.how === "辞書" ? -1 : 1)) };
}

// 1行から商品（品番3桁）を探す。番号 → 呼び名の順。呼び名が複数の品番に同じ長さで当たったら「あいまい」
export function findProducts(line, index) {
  const out = []; const add = (folder, code, how, qty) => { if (index.folders.has(folder) && !out.some((x) => x.folder === folder)) out.push({ folder, code: code || "", how, qty: qty || 0 }); };
  for (const m of line.matchAll(/ADS\s?(\d{3})([A-Z])?/gi)) add(m[1], m[2] ? `ADS${m[1]}${m[2].toUpperCase()}` : "", "番号");
  for (const m of line.matchAll(/(?<![\dA-Za-z.*\/])(\d{3})([A-Z])(\d+)個/g)) add(m[1], `ADS${m[1]}${m[2]}`, "番号", +m[3]);   // 「011A168個」
  const re = new RegExp(`(?<![\\dA-Za-z.*\\/])(\\d{3})(?!\\d)([A-Z](?![A-Za-z]))?[_ ]?(?=[${JP}])(?![${UNIT}])`, "g");
  for (const m of line.matchAll(re)) add(m[1], m[2] ? `ADS${m[1]}${m[2]}` : "", "番号");
  if (out.length) return { list: out, ambiguous: false };
  const t = norm(line); let hit = null, ambiguous = false;
  for (const x of index.names) {
    if (hit && x.n.length < hit.n.length) break;
    if (!t.includes(x.n)) continue;
    if (!hit) hit = x; else if (x.f !== hit.f && x.how === hit.how) ambiguous = true;
  }
  if (hit && !ambiguous) add(hit.f, "", hit.how);
  return { list: out, ambiguous };
}

// 1メッセージ → 報告の一覧。msg = {id, time(秒), who, body}
//   行ごとに「商品」と「状態」を探す。商品だけの行の後に「上記の商品が到着しました」と続く書き方にも対応する
export function parseMessage(msg, index) {
  const msgDate = new Date(msg.time * 1000 + 9 * 3600000).toISOString().slice(0, 10);
  const lines = cleanBody(msg.body).split(/\n/).map((s) => s.trim()).filter(Boolean);
  const events = [], unknown = [], leads = []; let pending = [], orphan = null, head = "";   // orphan = 「○○発注分 △△」とあるが品番が分からなかった行（次の行の状態と合わせて未判定に出す）
  const mk = (p, od, stage, line, date) => ({ folder: p.folder, code: p.code, how: p.how, orderDate: od, stage, date, qty: p.qty || 0,
    boxes: 0, cbm: 0, perBox: 0, msgId: String(msg.id), time: msg.time, who: msg.who || "", text: line.slice(0, 200) });
  for (const raw of lines) {
    // 納期の回答（「【001 リクルートバッグ 追加発注】」→「納期：25日間ぐらい」「納期：30日-35日間」）
    const hm = raw.match(/【\s*(?:ADS)?(\d{3})/i); if (hm && index.folders.has(hm[1])) head = hm[1];
    const lm = raw.match(/納期\s*[:：]?\s*(\d{1,3})\s*(?:日)?(?:間)?\s*(?:[-~〜～]\s*(\d{1,3}))?\s*日/);
    if (lm && head) { leads.push({ folder: head, days: Math.max(+lm[1], +(lm[2] || 0)), date: msgDate, msgId: String(msg.id), time: msg.time, text: raw.slice(0, 100) }); continue; }
    const od = takeOrderDate(raw, msgDate), line = od.rest, stage = findStage(line);
    const boxInfo = /\d\s*箱/.test(line) || /CBM/i.test(line);
    const looksCode = new RegExp(`(?<!\\d)\\d{3}(?!\\d)[A-Z]?[_ ]?[${JP}]|ADS\\s?\\d{3}`, "i").test(line);
    if (!od.has && !stage && !boxInfo && !looksCode) continue;
    if (/サンプル|見本|試作/.test(line)) { pending = []; orphan = null; continue; }   // サンプルの到着は発注の進捗ではない
    const { list, ambiguous } = findProducts(line, index);
    // 日付: 行の中の「11/16」「明日」など。無ければメッセージの日
    let date = msgDate; const dm = line.match(/(?<![\d.])(\d{1,2})\/(\d{1,2})(?![\d/])/);
    if (dm) date = withYear(+dm[1], +dm[2], msgDate, 60) || msgDate;
    else if (/明後日/.test(line)) date = addDays(msgDate, 2); else if (/明日/.test(line)) date = addDays(msgDate, 1);
    const bx = line.match(/(\d+)\s*箱/), cb = line.match(/(\d+(?:\.\d+)?)\s*CBM/i), qy = line.match(/(\d[\d,]*)\s*個/);
    if (list.length) {
      const evs = list.map((p) => { const e = mk(p, od.date, stage, raw, date); if (list.length === 1) { if (bx && cb) { e.boxes = +bx[1]; e.cbm = +cb[1]; } if (!e.qty && qy) e.qty = +qy[1].replace(/,/g, ""); } return e; });
      if (stage) { events.push(...evs); pending = []; }
      else if (evs.some((e) => e.boxes)) { events.push(...evs); pending = evs; }
      else pending = od.has || pending.length === 0 ? evs : pending.concat(evs);
    } else if (stage && pending.length) {
      for (const e of pending) events.push({ ...e, stage, date, text: (e.text + " ／ " + raw).slice(0, 200) });
      pending = [];
    } else if (stage && (od.has || ambiguous || orphan || /弊社|エスプリム|当社/.test(line))) {
      const amb = ambiguous || (orphan && orphan.ambiguous);
      unknown.push({ reason: amb ? "呼び名が複数の品番に当たる" : "品番が分からない", stage, orderDate: od.date || (orphan ? orphan.date : ""), date,
        msgId: String(msg.id), time: msg.time, who: msg.who || "", text: ((orphan && !od.has ? orphan.raw + " ／ " : "") + raw).slice(0, 200) });
      orphan = null;
    } else if (od.has && !stage) orphan = { raw, date: od.date, ambiguous };
  }
  // 「箱サイズ50*40*30cm、1箱120個入り」… メッセージの商品が1つだけの時に、その商品の入数・1箱の体積にする
  const body = lines.join("\n"), pb = body.match(/1\s*箱\s*(?:あたり)?\s*(\d+)\s*個\s*入/), sz = body.match(/箱サイズ\s*(\d+(?:\.\d+)?)\s*[*×xX]\s*(\d+(?:\.\d+)?)\s*[*×xX]\s*(\d+(?:\.\d+)?)\s*cm/i);
  const fs = [...new Set(events.map((e) => e.folder))];
  if (fs.length === 1 && (pb || sz)) for (const e of events) { if (pb) e.perBox = +pb[1]; if (sz) e.boxCbm = Math.round(sz[1] * sz[2] * sz[3] / 1000) / 1000; }
  return { events, unknown, leads };
}

// 生産中の発注を「発注日｜品番3桁」のロットにまとめる。orders = [{id, d}]（status=production のもの）
export function buildLots(orders, products) {
  const lots = {};
  for (const { d } of orders) {
    if (!d || d.status !== "production") continue;
    const code = String(d.code || "").toUpperCase(), remain = (Number(d.qty) || 0) - (Number(d.shipped) || 0);
    // 発注日は「2026-10-06」に揃える（「2026/10/6」や前後に文字が付いた値もあるため。読めない日付の発注は飛ばす）
    const dm = String(d.date || "").match(/(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/);
    const date = dm ? `${dm[1]}-${dm[2].padStart(2, "0")}-${dm[3].padStart(2, "0")}` : "";
    const folder = (code.match(/ADS(\d{3})/) || [])[1];
    if (!folder || !date || remain <= 0) continue;
    const key = `${date}|${folder}`, p = products[code] || {};
    const lot = (lots[key] ||= { key, date, folder, name: "", supplier: d.supplier || "", items: [], remain: 0 });
    if (!lot.name && p.name) lot.name = p.name;
    const it = lot.items.find((x) => x.code === code);
    if (it) it.remain += remain; else lot.items.push({ code, vari: p.vari || "", remain });
    lot.remain += remain;
  }
  for (const l of Object.values(lots)) l.items.sort((a, b) => (a.code < b.code ? -1 : 1));
  return lots;
}

// 報告をロットに結び付ける。発注日があれば近い日のロット（±10日）、無ければその品番のロットが1つの時だけ
export function resolveLot(ev, lots) {
  const cand = Object.values(lots).filter((l) => l.folder === ev.folder);
  if (!cand.length) return { reason: "生産中の発注が無い（発注管理に未登録・出荷済み・修理分など）" };
  if (ev.orderDate) {
    const best = cand.map((l) => ({ l, diff: Math.abs(dayDiff(l.date, ev.orderDate)) })).sort((a, b) => a.diff - b.diff)[0];
    return best.diff <= 10 ? { lot: best.l } : { reason: `発注日 ${ev.orderDate} に近い生産中の発注が無い` };
  }
  return cand.length === 1 ? { lot: cand[0] } : { reason: "発注日が書かれておらず、生産中の発注が複数ある" };
}

// 輸送手段の推奨（エスプリムに現物があるロットだけ）
//   cfg = {lclDays, containerDays}（混載便・コンテナで国内に入庫するまでの日数。出荷待ちを含む）
//   cost = {cont40, lcl, ocs}（1個あたりの国際送料・円。原価シートの L〜N 列。無ければ料金は出さない）
//   groups = {商品コード: teps-2 のグループ}（「事務所在庫」の商品はコンテナを使わない＝混載便か OCS。「UF在庫」などは全パターン）
//   OCS の行き先はいつも事務所。型番ごとに「（国内在庫＋輸送中）÷ 1日の販売」で何日もつかを出し、
//     UF在庫:   混載便でも間に合わない分 → OCS（事務所宛） ／ コンテナだと間に合わない分 → 混載便 ／ それ以外 → コンテナ
//     事務所在庫: 混載便でも間に合わない分 → OCS（事務所宛） ／ 残りは全部 → 混載便（事務所宛）
export function recommend(lot, products, cfg, perBox, cost, groups = {}) {
  const rows = [], per = []; let worst = 0, offices = 0, items = 0; const tot = { ocs: 0, lcl: 0, cont: 0 };   // per = 型番ごとの OCS／混載便／コンテナ の数（アプリのコンテナ計算用）
  const yen = (n) => "¥" + n.toLocaleString("ja-JP");
  for (const it of lot.items) {
    const p = products[it.code]; if (!p) continue;
    const office = groups[it.code] === "事務所在庫"; items++; if (office) offices++;
    // 在庫がマイナスの倉庫（事務所在庫の引き当て超過など）は 0 として数える（マイナスのまま足すと日数がマイナスになり OCS が膨らむ）
    //   未着（unarrived）= 国内の倉庫から FBA・RSL へ送って、まだ在庫になっていない分（FBA は teps-2 の FBA納品リードタイム、RSL は一元管理の UF出荷依頼）。出荷で UF・事務所の在庫が大きく減っても、ここで足し戻す
    const stock = ["office", "warehouse", "fba", "rsl"].reduce((s, k) => s + Math.max(0, Number(p[k]) || 0), 0), transit = Math.max(0, Number(p.transit) || 0);
    const unarrived = Math.max(0, Number(p.unarrived) || 0);
    const planned = Math.max(0, Number(p.planned) || 0);   // 同じ型番の別ロット（エスプリムにある古い分）で、もう OCS・混載便にした数
    const daily = (Number(p.demand) || Number(p.monthly) || 0) / 30;
    // 箱単位にする: 端数が1箱の半分を超えたら1箱足し、半分以下なら切り捨てる（例: 1箱45個で 不足2個 → 0個、不足50個 → 45個、不足70個 → 90個）
    const box = (q) => { if (!(perBox > 0)) return q; const full = Math.floor(q / perBox), rest = q - full * perBox; return (full + (rest > perBox / 2 ? 1 : 0)) * perBox; };
    // ランク別の余裕日数（settings/chatSync.rankSafety。既定 A 5日・B 3日・C 1日）。C は OCS を使わず混載便まで待つ（rankNoOcs）
    const rank = p.rank || "", RS = { A: 5, B: 3, C: 1, ...(cfg.rankSafety || {}) };
    const safe = rank && RS[rank] != null ? Number(RS[rank]) || 0 : Number(cfg.safetyDays) || 0, lclTo = cfg.lclDays + safe, contTo = cfg.containerDays + safe;
    const noOcs = rank === "C" && cfg.rankNoOcs !== false;
    // 輸送中（一元管理の輸送中タブ）は、お届け予定日に在庫に入る。予定日の分からない分（同期の輸送中の数と合わない分）は、今ある扱い
    const t0 = Date.parse(cfg.today || new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10));
    const arr = (p.arrivals || []).map((a) => ({ qty: Number(a.qty) || 0, d: Math.max(0, Math.round((Date.parse(a.eta) - t0) / 86400000)), eta: a.eta, c: !!a.container, est: !!a.est })).filter((a) => a.qty > 0);
    const transitNow = Math.max(0, transit - arr.reduce((s, a) => s + a.qty, 0));
    const start = stock + unarrived + planned + transitNow;
    // 1日ずつ在庫を動かして、日ごとの不足を出す（届いた日に足し、1日分売れる）
    const H = Math.ceil(contTo) + 1;
    const ocsAt = Math.max(0, Math.round(Number(cfg.ocsDays) || 0));                        // OCS が届く日（それより前の欠品は OCS では埋められない）
    const sim = (add, at = 0) => { let inv = start, out = null; const short = new Array(H).fill(0);
      for (let t = 0; t < H; t++) { if (t === at) inv += add; for (const a of arr) if (a.d === t) inv += a.qty; inv -= daily; if (inv < 0) { short[t] = -inv; inv = 0; if (out == null) out = t; } }
      return { short, out }; };
    const sumShort = (sh, from, to) => sh.slice(Math.max(0, Math.floor(from)), Math.max(0, Math.ceil(to))).reduce((s, x) => s + x, 0);
    const s1 = daily > 0 ? sim(0) : { short: new Array(H).fill(0), out: null };
    const days = daily > 0 ? (s1.out != null ? s1.out : Math.max(H, (start + arr.reduce((s, a) => s + a.qty, 0)) / daily)) : Infinity;   // もつ日数（最初に在庫が切れる日）
    const cap = it.remain == null ? Infinity : it.remain;                                   // 数量が分からない時（一元管理に発注なし）は上限なし・コンテナ分は出さない
    let ocsQty = 0, lclQty = 0;
    const need = Math.ceil(sumShort(s1.short, ocsAt, lclTo));                               // OCS が届いてから混載便が届くまでの不足（輸送中が届く分は差し引き済み）
    const cWait = noOcs ? s1.short.slice(0, cfg.lclDays).filter((x) => x > 0).length : 0;    // C: 混載便を待つ間に欠品しそうな日数
    if (need > 0 && !noOcs) ocsQty = Math.min(box(need), cap);   // 半分以下の端数は切り捨て（0 になれば OCS なし。その分は混載便の計算に回る）
    if (office) lclQty = isFinite(cap) ? Math.max(0, cap - ocsQty) : 0;                    // 事務所在庫は残りを全部 混載便
    else { const n2 = daily > 0 ? Math.ceil(sumShort(sim(ocsQty, ocsAt).short, lclTo, contTo)) : 0; if (n2 > 0) lclQty = Math.min(box(n2), cap - ocsQty); }
    const contQty = office || !isFinite(cap) ? 0 : Math.max(0, cap - ocsQty - lclQty);
    const gap = cfg.ocsDays && days < cfg.ocsDays ? Math.ceil(cfg.ocsDays - days) : 0;   // OCS でも届くまでに欠品する日数の目安
    const base = cost ? (office ? cost.lcl : cost.cont40 || cost.lcl) : 0;               // 送料差の基準: 事務所在庫は混載便、UF在庫はコンテナ（40ft）
    const extra = (q, unit) => (q > 0 && unit > 0 && base > 0 && unit > base ? Math.round((unit - base) * q) : 0);
    const d = isFinite(days) ? Math.floor(days) : null;
    tot.ocs += ocsQty; tot.lcl += lclQty; tot.cont += contQty;
    // 根拠（アプリの「OCSにした根拠」用）: 在庫・未着・輸送中・別ロット・1日の販売・混載便／コンテナで届くまでの日数（余裕込み）
    per.push({ code: it.code, vari: it.vari || "", remain: isFinite(cap) ? cap : null, ocs: ocsQty, lcl: lclQty, cont: contQty, days: isFinite(days) ? Math.floor(days) : null, office, gap,
      stock, unarrived, transit, planned, daily: Math.round(daily * 10) / 10, lclTo, contTo, rank, safe, cWait, start: Math.round(start), need,
      arrivals: arr.filter((a) => a.d < H).slice(0, 6).map((a) => ({ qty: a.qty, eta: a.eta, c: a.c, est: a.est })), transitNow,
      monthly: Number(p.monthly) || 0, demand: Number(p.demand) || 0,   // 倉庫ごとの在庫（office は「事務所在庫の商品か」に使っているので s〜 の名前で持つ）
      sOffice: Math.max(0, Number(p.office) || 0), sUf: Math.max(0, Number(p.warehouse) || 0), sFba: Math.max(0, Number(p.fba) || 0), sRsl: Math.max(0, Number(p.rsl) || 0), prod: Math.max(0, Number(p.prod) || 0) });
    if (cWait > 0) rows.push({ code: it.code, vari: it.vari, mode: 0, note: true, cWait, stock, unarrived, transit, planned, days: d, office });
    if (ocsQty > 0) rows.push({ code: it.code, vari: it.vari, mode: 2, qty: ocsQty, stock, unarrived, transit, arr, planned, days: d, office, gap, extra: extra(ocsQty, cost && cost.ocs), noCost: !!cost && !(cost.ocs > 0) });
    if (lclQty > 0 && (!office || ocsQty > 0 || days < cfg.containerDays)) rows.push({ code: it.code, vari: it.vari, mode: 1, qty: lclQty, stock, unarrived, transit, arr, planned, days: d, office, extra: office ? 0 : extra(lclQty, cost && cost.lcl) });
    if (ocsQty > 0) worst = 2; else if (lclQty > 0 && !office) worst = Math.max(worst, 1);
  }
  const allOffice = items > 0 && offices === items;
  if (allOffice && worst === 0) worst = 1;                                                     // 事務所在庫はコンテナを使わない
  rows.sort((a, b) => b.mode - a.mode || (a.days ?? 1e9) - (b.days ?? 1e9));
  const label = worst === 2 ? "OCS" : worst === 1 ? "混載便" : "コンテナ";
  const dest = (r) => (r.mode === 2 ? "OCS→事務所" : r.office ? "混載→事務所" : "混載→UF");
  const detail = rows.map((r) => r.note ? `Cランクのため OCS なし ${r.vari || r.code}（あと${r.days ?? "?"}日）\n　⚠ 混載便が届くまで約${r.cWait}日欠品の見込み` : `${dest(r)} ${r.vari || r.code} ${r.qty}個（在庫${r.stock}${r.unarrived ? "＋未着" + r.unarrived : ""}${r.transit ? "＋輸送中" + r.transit + (r.arr && r.arr.length ? "（" + r.arr.map((a) => `${Number(a.eta.slice(5, 7))}/${Number(a.eta.slice(8, 10))}着${a.qty}`).join("・") + "）" : "") : ""}${r.planned ? "＋別ロットで手配" + r.planned : ""}${r.days != null ? "・あと" + r.days + "日" : ""}` +
    (r.extra > 0 ? `・${r.office && r.mode === 2 ? "混載比" : "コンテナ比"} +${yen(r.extra)}` : r.mode === 2 && r.noCost ? "・OCS料金未登録" : "") + "）" +
    (r.gap > 0 ? `\n　⚠ OCSでも届くまで約${r.gap}日欠品の見込み` : "")).join("\n");
  const extraTotal = rows.reduce((s, r) => s + (r.extra || 0), 0);
  const ds = rows.map((r) => r.days).filter((x) => x != null);
  // 推奨の欄に出す内訳の合計（例: OCS 140／混載便 140／コンテナ 20）
  const summary = [tot.ocs ? `OCS ${tot.ocs}` : "", tot.lcl ? `混載便 ${tot.lcl}` : "", tot.cont ? `コンテナ ${tot.cont}` : ""].filter(Boolean).join("／") || label;
  if (allOffice && !rows.length) return { mode: worst, label, summary, detail: "全数 混載→事務所（在庫は足りている）", rows, per, tot, minDays: null, extraTotal: 0, office: "事務所在庫" };
  return { mode: worst, label, summary, detail, rows, per, tot, minDays: ds.length ? Math.min(...ds) : null, extraTotal, office: allOffice ? "事務所在庫" : offices ? "一部 事務所在庫" : "UF在庫" };
}

// 参考データ（Google スプレッドシート。人が管理しているものを読むだけ）
//   leadRows: 発注・入庫の入力シート [[…, 出荷日(I), 入庫日(J), 期間, 輸送会社(L), …]] → 輸送方法ごとの日数（直近 days 日に出荷した分の 80% 値）
//   costRows: 原価シート [[型番(A), …, 20ft(K), 40ft(L), 混載便(M), OCS(N), …, 国際入数(W)]] → 品番3桁ごとの 1個あたり送料・入数
const toDate = (s) => { const m = String(s || "").match(/(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN; };
const num = (s) => { const n = Number(String(s ?? "").replace(/[,¥円\s]/g, "")); return isFinite(n) ? n : 0; };
export const LEAD_MODES = { ocs: /^OCS/i, lcl: /^(海源|TW|EW)(?!.*コンテナ)/, container: /コンテナ/ };
export function leadTimes(leadRows, now = Date.now(), days = 180) {
  const v = { ocs: [], lcl: [], container: [] };
  for (const r of leadRows || []) {
    const a = toDate(r[8]), b = toDate(r[9]), co = String(r[11] || "").trim();
    if (!co || isNaN(a) || isNaN(b) || now - a > days * 86400000) continue;
    const d = Math.round((b - a) / 86400000); if (d < 0 || d > 120) continue;
    for (const [k, re] of Object.entries(LEAD_MODES)) if (re.test(co)) { v[k].push(d); break; }
  }
  const out = {};
  for (const [k, list] of Object.entries(v)) if (list.length >= 5) { list.sort((x, y) => x - y); out[k] = { p80: list[Math.min(list.length - 1, Math.floor(list.length * 0.8))], n: list.length }; }
  return out;
}
// 原価シートの商品名 → 品番3桁（チャットの呼び名の辞書を補う。「マザーズトート M」のサイズを外した名前は、ほかの品番と重ならない時だけ）
export function costNames(costRows) {
  const full = {}, base = {};
  for (const r of costRows || []) {
    const m = String(r[0] || "").match(/^ADS(\d{3})/i), name = String(r[1] || "").normalize("NFKC").trim(); if (!m || !name) continue;
    full[name] = m[1];
    const b = name.replace(/\s*(\(\d+L\)|\d+L|XL|S|M|L)$/i, "").trim();
    if (b && b !== name) (base[b] ||= new Set()).add(m[1]);
  }
  for (const [b, set] of Object.entries(base)) if (set.size === 1 && !full[b]) full[b] = [...set][0];
  return full;
}
export function costTable(costRows) {
  const out = {};
  for (const r of costRows || []) {
    const m = String(r[0] || "").match(/^ADS(\d{3})/i); if (!m) continue;
    // 送料（1個あたり）: K=20ft・L=40ft・M=混載便・N=OCS ／ T=原価計②（送料・関税・検品・国内送料・倉庫代こみ）／ U=Amazon販売価格・V=楽天販売価格 ／ W=国際入数
    const x = { cont20: num(r[10]), cont40: num(r[11]), lcl: num(r[12]), ocs: num(r[13]), perBox: num(r[22]), cost2: num(r[19]), amazon: num(r[20]), rakuten: num(r[21]), intl: num(r[9]) };
    const o = out[m[1]];
    if (!o) out[m[1]] = x;   // サイズ違い（ADS002-M／-L）は1つ目を使い、入数は小さい方（箱数を少なく見積もらないため）
    else if (x.perBox > 0 && (!o.perBox || x.perBox < o.perBox)) o.perBox = x.perBox;
  }
  return out;
}
