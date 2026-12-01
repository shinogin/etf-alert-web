// ============================================================
//  売買記録モジュール (trades.js)
//  app.js には手を加えず、この1ファイルで完結させる
// ============================================================

const tsb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const POSITION_LABELS = {
  margin_long: "信用買い",
  cash_long: "現物買い",
  margin_short: "信用売り",
};

// アプリ内で実際に使われている通知レベルの全種類(既定値+カテゴリ別既定値の和集合)
const ALERT_LEVEL_OPTIONS = [-2, -3, -5, -7, -8, -10];

// ---------- ユーティリティ ----------
function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function yen(n) {
  if (n == null) return "—";
  return (n < 0 ? "−" : "") + "¥" + Math.abs(Math.round(n)).toLocaleString();
}

function signPct(n) {
  if (n == null) return "—";
  return (n > 0 ? "+" : "") + Number(n).toFixed(2) + "%";
}

function pnlClass(n) {
  if (n == null) return "";
  return n > 0 ? "pnl-plus" : n < 0 ? "pnl-minus" : "";
}

function daysSince(dateStr) {
  const ms = new Date(todayStr()) - new Date(dateStr);
  return Math.round(ms / 86400000);
}

function catalogName(code) {
  const e = (typeof catalogCache !== "undefined" ? catalogCache : []).find(
    (c) => c.code === code
  );
  return e ? e.name : "";
}

function alertLevelOptionsHtml(selected) {
  const sel = selected == null || selected === "" ? "" : Number(selected);
  let html = `<option value="" ${sel === "" ? "selected" : ""}>選択なし</option>`;
  html += ALERT_LEVEL_OPTIONS.map(
    (lvl) => `<option value="${lvl}" ${sel === lvl ? "selected" : ""}>${lvl}%</option>`
  ).join("");
  return html;
}

// ---------- 撤退ルール ----------
// 2026-11-30決定。1986〜2026年の日経平均・S&P500・NASDAQ100・SOX（2倍型は日次×2で合成）で、
// 当日-3%かつ20日高値比-7%以上で買った480件を検証した結果:
//  損切りなし63日保有 → 平均 1倍+3.5% / 2倍+6.6%、悪いほうから5% 1倍-28% / 2倍-53%
//  このルール       → 平均 1倍+2.6% / 2倍+5.3%、悪いほうから5% 1倍-12% / 2倍-31%
// 固定の-10〜-20%損切りより平均を下げずに大負けを減らせる。追証で先に強制決済されないよう、
// 保証金は1倍で建玉の50%以上、2倍で60%以上が前提。
const EXIT_RULE_HTML = `
  <div class="card" style="font-size:12px;line-height:1.7;text-align:left;">
    <div style="font-weight:bold;font-size:13px;margin-bottom:4px;">撤退ルール</div>
    <div>① 連動先の指数が200日線を下回り、かつ200日線が下向き（20営業日前より低い）になったら撤退</div>
    <div>② 安全弁：1倍型は−30%、2倍型は−40%で撤退</div>
    <div>③ ①②に当たらなければ63営業日で決済</div>
    <div class="meta" style="margin-top:4px;">追証で先に強制決済されないよう、保証金は1倍型で建玉の50%以上、2倍型で60%以上</div>
  </div>`;

function addBusinessDays(dateStr, n) {
  const d = new Date(dateStr + "T00:00:00");
  let k = 0;
  while (k < n) {
    d.setDate(d.getDate() + 1);
    const w = d.getDay();
    if (w !== 0 && w !== 6) k++;
  }
  return d.toISOString().slice(0, 10);
}
function businessDaysSince(dateStr) {
  const d = new Date(dateStr + "T00:00:00"), today = new Date();
  let k = 0;
  while (d < today) {
    d.setDate(d.getDate() + 1);
    const w = d.getDay();
    if (w !== 0 && w !== 6 && d <= today) k++;
  }
  return k;
}

function exitStatusHtml(code, upPct, firstDate, trend) {
  const cat = typeof catalogCache !== "undefined" ? catalogCache : [];
  const lev = !!cat.find((c) => c.code === code)?.is_leveraged;
  const lines = [];
  let hit = false;

  // ① トレンド
  const sym = trend?.byCode?.[code];
  const r = sym ? trend.refs?.[sym] : null;
  if (r && r.ma200) {
    const gap = (r.close / r.ma200 - 1) * 100;
    const slope = (r.ma200 / r.ma200prev - 1) * 100;
    const on = r.below && r.falling;
    hit = hit || on;
    lines.push(
      `① ${r.label}：200日線より${gap >= 0 ? "上" : "下"}（${signPct(gap)}）、線は${slope >= 0 ? "上向き" : "下向き"}（20日で${signPct(slope)}）` +
        (on
          ? ' → <b style="color:#c0392b">撤退条件に該当</b>'
          : r.flatDays
          ? ` → 未該当（今の価格のまま横ばいなら約${r.flatDays}営業日後に下向き）`
          : " → 未該当")
    );
  } else {
    lines.push("① 連動先の指数が判定できません（2倍型で対応表にない銘柄）");
  }

  // ② 安全弁
  const floor = lev ? -40 : -30;
  if (upPct != null) {
    const on = upPct <= floor;
    hit = hit || on;
    lines.push(`② 安全弁 ${floor}%：今 ${signPct(upPct)}` + (on ? ' → <b style="color:#c0392b">撤退条件に該当</b>' : ` → あと${(upPct - floor).toFixed(1)}%`));
  }

  // ③ 期限
  const passed = businessDaysSince(firstDate);
  const due = addBusinessDays(firstDate, 63);
  const on3 = passed >= 63;
  hit = hit || on3;
  lines.push(`③ 63営業日の期限：${due}（${passed}営業日経過）` + (on3 ? ' → <b style="color:#c0392b">期限到来</b>' : ""));

  return `<div style="text-align:left;margin-top:6px;padding:6px 8px;border-left:3px solid ${hit ? "#c0392b" : "#888"};background:#8881;font-size:12px;line-height:1.7;">
    ${lines.map((l) => `<div>${l}</div>`).join("")}
    <div class="meta">${sym && trend?.generated ? `判定は${new Date(trend.generated).toLocaleDateString("ja-JP")}の終値。祝日は数えていません` : ""}</div>
  </div>`;
}

// ---------- 描画 ----------
let tradesCache = [];

async function loadTrades() {
  const root = document.getElementById("trades-body");
  root.innerHTML = '<div class="empty">読み込み中…</div>';

  const [{ data: rows, error }, { data: statsRows }] = await Promise.all([
    tsb.from("trade_record").select("*").order("entry_date", { ascending: false }),
    tsb.from("trade_stats").select("*").limit(1),
  ]);

  if (error) {
    root.innerHTML =
      '<div class="empty">読み込みに失敗しました。<br/>Supabaseで trade_record を作成しましたか？<br/><small>' +
      error.message +
      "</small></div>";
    return;
  }

  const trades = rows || [];
  tradesCache = trades;
  const open = trades.filter((t) => !t.is_closed);
  const closed = trades.filter((t) => t.is_closed);

  // 未決済分の現在価格を取得して含み損益を計算
  let priceByCode = {};
  if (open.length > 0) {
    const codes = [...new Set(open.map((t) => t.code))];
    const { data: states } = await tsb
      .from("etf_user_state")
      .select("code,last_price,last_change_pct")
      .in("code", codes);
    (states || []).forEach((s) => (priceByCode[s.code] = s));
  }

  // 撤退判定用（200日線）。ページ生成が毎営業日つくる web/trend.json を読む
  let trend = null;
  if (open.length > 0) {
    try {
      trend = await fetch(`trend.json?t=${Date.now()}`, { cache: "no-store" }).then((r) => (r.ok ? r.json() : null));
    } catch (e) {
      trend = null;
    }
  }

  const st = (statsRows && statsRows[0]) || {};
  let unrealized = 0;
  open.forEach((t) => {
    const p = priceByCode[t.code]?.last_price;
    if (p != null) {
      const dir = t.position_type === "margin_short" ? -1 : 1;
      unrealized += dir * (p - t.entry_price) * t.quantity;
    }
  });

  let html = "";

  // --- サマリー ---
  html += '<div class="card trade-summary">';
  html += "<h3>成績サマリー</h3>";
  html += '<div class="stat-grid">';
  // 決済分の%を単純平均した「平均リターン」は、金額の大小も保有中の含み損も反映しないため出さない。
  // 代わりに確定損益と含み損益を足した「合計損益」を先頭に置き、実際に増えた(減った)金額で見る。
  const total = (st.total_pnl ?? 0) + unrealized;
  html += statCell("合計損益(確定+含み)", yen(total), pnlClass(total));
  html += statCell("確定損益", yen(st.total_pnl), pnlClass(st.total_pnl));
  html += statCell("含み損益", yen(unrealized), pnlClass(unrealized));
  html += statCell("勝率(決済分)", st.win_rate_pct != null ? st.win_rate_pct + "%" : "—");
  html += statCell("決済回数", (st.closed_trades ?? 0) + "回");
  html += statCell("平均保有", st.avg_holding_days != null ? st.avg_holding_days + "日" : "—");
  html += "</div></div>";

  // --- 新規記録ボタン ---
  html +=
    '<button id="trade-new-btn" class="btn-primary" style="width:100%;margin:12px 0;">＋ 新しい建玉を記録</button>';
  html += '<div id="trade-form-wrap"></div>';

  // --- 保有中 ---
  // 同じ銘柄を複数回に分けて買うことが多いため(じわじわ下げの買い増しなど)、
  // 銘柄+建玉種別ごとにまとめ、平均取得単価と合計で表示する。
  // 返済・編集は建玉単位で行う必要があるので、内訳は折りたたみで残す。
  const openGroups = [];
  const groupIndex = {};
  open.forEach((t) => {
    const key = `${t.code}/${t.position_type}`;
    if (groupIndex[key] == null) {
      groupIndex[key] = openGroups.length;
      openGroups.push({ key, code: t.code, position_type: t.position_type, name: t.name, items: [] });
    }
    openGroups[groupIndex[key]].items.push(t);
  });

  html += `<h2 style="font-size:16px;margin-top:20px;">保有中 (${open.length})</h2>`;
  html += EXIT_RULE_HTML;
  if (open.length === 0) {
    html += '<div class="empty">保有中の建玉はありません</div>';
  } else {
    openGroups.forEach((g) => {
      const cur = priceByCode[g.code]?.last_price;
      const dir = g.position_type === "margin_short" ? -1 : 1;
      const qty = g.items.reduce((a, t) => a + t.quantity, 0);
      const cost = g.items.reduce((a, t) => a + t.entry_price * t.quantity, 0);
      const avgPrice = qty > 0 ? cost / qty : 0;
      const up = cur != null ? dir * (cur - avgPrice) * qty : null;
      const upPct = cur != null && avgPrice > 0 ? (dir * (cur - avgPrice) / avgPrice) * 100 : null;
      const multi = g.items.length > 1;
      // 建玉が複数ある場合は最初の1回を建玉日として扱う
      const firstDate = g.items.reduce((a, t) => (t.entry_date < a ? t.entry_date : a), g.items[0].entry_date);

      html += '<div class="card trade-card">';
      html += `<div class="trade-head"><span class="name">${g.name || catalogName(g.code)}</span>
               <span class="code">${g.code}</span></div>`;
      html += `<div class="meta">${POSITION_LABELS[g.position_type] || g.position_type}${
        multi ? `／${g.items.length}回に分けて建玉` : ""
      }</div>`;
      html += `<div class="trade-line">${multi ? "平均取得 " : "建玉 "}${Math.round(avgPrice).toLocaleString()}円 × ${qty}株
               <span class="meta">(${multi ? "初回 " : ""}${firstDate} / ${daysSince(firstDate)}日経過)</span></div>`;
      html += `<div class="trade-line">現在 ${cur != null ? cur.toLocaleString() + "円" : "—"}
               　<span class="${pnlClass(up)}">${yen(up)}　${signPct(upPct)}</span></div>`;
      if (g.position_type !== "margin_short") html += exitStatusHtml(g.code, upPct, firstDate, trend);

      if (multi) {
        html += `<details class="trade-breakdown"><summary class="meta" style="cursor:pointer;padding:6px 0;">内訳 ${g.items.length}件を表示</summary>`;
      }
      g.items.forEach((t) => {
        const tUp = cur != null ? dir * (cur - t.entry_price) * t.quantity : null;
        const tUpPct = cur != null ? (dir * (cur - t.entry_price) / t.entry_price) * 100 : null;
        html += `<div style="${multi ? "border-top:1px solid #8883;padding-top:8px;" : ""}margin-top:8px;">`;
        if (multi) {
          html += `<div class="trade-line" style="font-size:13px;">${t.entry_date}　${t.entry_price.toLocaleString()}円 × ${t.quantity}株
                   　<span class="${pnlClass(tUp)}">${yen(tUp)}　${signPct(tUpPct)}</span></div>`;
        }
        if (t.alert_level != null) html += `<div class="meta">${t.alert_level}%アラート発</div>`;
        if (t.memo) html += `<div class="meta">${t.memo}</div>`;
        html += `<div style="display:flex;gap:8px;margin-top:6px;">`;
        html += `<button class="toggle trade-close-btn" data-id="${t.id}" style="flex:1;">返済を記録</button>`;
        html += `<button class="toggle trade-edit-btn" data-id="${t.id}" style="flex:1;">編集</button>`;
        html += `</div></div>`;
      });
      if (multi) html += `</details>`;
      html += "</div>";
    });
  }

  // --- 決済済み ---
  html += `<h2 style="font-size:16px;margin-top:20px;">決済済み (${closed.length})</h2>`;
  if (closed.length === 0) {
    html += '<div class="empty">まだありません</div>';
  } else {
    closed.forEach((t) => {
      html += '<div class="card trade-card">';
      html += `<div class="trade-head"><span class="name">${t.name || catalogName(t.code)}</span>
               <span class="code">${t.code}</span></div>`;
      html += `<div class="trade-line">${t.entry_date} → ${t.exit_date}　<span class="meta">${t.holding_days}日</span></div>`;
      html += `<div class="trade-line">${t.entry_price.toLocaleString()} → ${t.exit_price.toLocaleString()}円 × ${t.quantity}株</div>`;
      html += `<div class="trade-line ${pnlClass(t.pnl)}" style="font-weight:600;">${yen(t.pnl)}　${signPct(t.return_pct)}</div>`;
      if (t.memo) html += `<div class="meta">${t.memo}</div>`;
      html += `<div style="display:flex;gap:8px;margin-top:8px;">`;
      html += `<button class="toggle trade-edit-btn" data-id="${t.id}" style="flex:1;">編集</button>`;
      html += `<button class="toggle btn-delete trade-del-btn" data-id="${t.id}" style="flex:1;">削除</button>`;
      html += `</div>`;
      html += "</div>";
    });
  }

  root.innerHTML = html;
  wireTradeEvents();
}

function statCell(label, value, cls = "") {
  return `<div class="stat-cell"><div class="stat-label">${label}</div>
          <div class="stat-value ${cls}">${value}</div></div>`;
}

// ---------- イベント配線 ----------
function wireTradeEvents() {
  document.getElementById("trade-new-btn")?.addEventListener("click", showTradeForm);
  document.querySelectorAll(".trade-close-btn").forEach((b) =>
    b.addEventListener("click", () => showCloseForm(Number(b.dataset.id)))
  );
  document.querySelectorAll(".trade-del-btn").forEach((b) =>
    b.addEventListener("click", () => deleteTrade(Number(b.dataset.id)))
  );
  document.querySelectorAll(".trade-edit-btn").forEach((b) =>
    b.addEventListener("click", () => {
      const t = tradesCache.find((x) => x.id === Number(b.dataset.id));
      if (t) showEditForm(t);
    })
  );
}

// ---------- 新規建玉フォーム ----------
function showTradeForm(prefill = {}) {
  const wrap = document.getElementById("trade-form-wrap");
  const cat = typeof catalogCache !== "undefined" ? catalogCache : [];
  const options = cat
    .map((c) => `<option value="${c.code}">${c.code} ${c.name}</option>`)
    .join("");

  wrap.innerHTML = `
    <div class="card">
      <h3>新しい建玉</h3>
      <label class="f-label">銘柄コード</label>
      <input id="tf-code" list="tf-code-list" class="f-input" placeholder="1306" value="${prefill.code || ""}" />
      <datalist id="tf-code-list">${options}</datalist>

      <label class="f-label">取引種別</label>
      <select id="tf-type" class="f-input">
        <option value="margin_long">信用買い</option>
        <option value="cash_long">現物買い</option>
        <option value="margin_short">信用売り</option>
      </select>

      <label class="f-label">建玉日</label>
      <input id="tf-date" type="date" class="f-input" value="${prefill.date || todayStr()}" />

      <label class="f-label">約定価格（円）</label>
      <input id="tf-price" type="number" step="0.1" inputmode="decimal" class="f-input" value="${prefill.price || ""}" />

      <label class="f-label">株数</label>
      <input id="tf-qty" type="number" step="1" inputmode="numeric" class="f-input" value="${prefill.qty || ""}" />

      <label class="f-label">きっかけのアラートレベル（任意）</label>
      <select id="tf-level" class="f-input">${alertLevelOptionsHtml(prefill.level)}</select>

      <label class="f-label">メモ（任意）</label>
      <input id="tf-memo" type="text" class="f-input" placeholder="リバウンド狙い" />

      <div style="display:flex;gap:8px;margin-top:12px;">
        <button id="tf-save" class="btn-primary" style="flex:1;">保存</button>
        <button id="tf-cancel" class="toggle" style="flex:1;">やめる</button>
      </div>
    </div>`;

  document.getElementById("tf-cancel").addEventListener("click", () => (wrap.innerHTML = ""));
  document.getElementById("tf-save").addEventListener("click", saveTrade);
  wrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function saveTrade() {
  const code = document.getElementById("tf-code").value.trim();
  const price = parseFloat(document.getElementById("tf-price").value);
  const qty = parseInt(document.getElementById("tf-qty").value, 10);
  const levelRaw = document.getElementById("tf-level").value;
  const memo = document.getElementById("tf-memo").value.trim();

  if (!code || !(price > 0) || !(qty > 0)) {
    alert("銘柄コード・約定価格・株数は必須です");
    return;
  }

  const btn = document.getElementById("tf-save");
  btn.disabled = true;
  btn.textContent = "保存中…";

  const { error } = await tsb.from("trade_record").insert({
    code,
    name: catalogName(code) || null,
    position_type: document.getElementById("tf-type").value,
    alert_level: levelRaw === "" ? null : parseFloat(levelRaw),
    entry_date: document.getElementById("tf-date").value,
    entry_price: price,
    quantity: qty,
    memo: memo || null,
  });

  if (error) {
    alert("保存に失敗しました: " + error.message);
    btn.disabled = false;
    btn.textContent = "保存";
    return;
  }
  document.getElementById("trade-form-wrap").innerHTML = "";
  await loadTrades();
}

// ---------- 返済フォーム ----------
function showCloseForm(id) {
  const wrap = document.getElementById("trade-form-wrap");
  wrap.innerHTML = `
    <div class="card">
      <h3>返済を記録</h3>
      <label class="f-label">返済日</label>
      <input id="cf-date" type="date" class="f-input" value="${todayStr()}" />
      <label class="f-label">約定価格（円）</label>
      <input id="cf-price" type="number" step="0.1" inputmode="decimal" class="f-input" />
      <label class="f-label">手数料＋金利の合計（円）</label>
      <input id="cf-fee" type="number" step="1" inputmode="numeric" class="f-input" value="0" />
      <div style="display:flex;gap:8px;margin-top:12px;">
        <button id="cf-save" class="btn-primary" style="flex:1;">保存</button>
        <button id="cf-cancel" class="toggle" style="flex:1;">やめる</button>
      </div>
    </div>`;
  document.getElementById("cf-cancel").addEventListener("click", () => (wrap.innerHTML = ""));
  document.getElementById("cf-save").addEventListener("click", async () => {
    const price = parseFloat(document.getElementById("cf-price").value);
    if (!(price > 0)) {
      alert("約定価格を入力してください");
      return;
    }
    const { error } = await tsb
      .from("trade_record")
      .update({
        exit_date: document.getElementById("cf-date").value,
        exit_price: price,
        fee: parseInt(document.getElementById("cf-fee").value || "0", 10),
      })
      .eq("id", id);
    if (error) {
      alert("保存に失敗しました: " + error.message);
      return;
    }
    wrap.innerHTML = "";
    await loadTrades();
  });
  wrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// ---------- 編集フォーム（入力ミスの修正用） ----------
function showEditForm(t) {
  const wrap = document.getElementById("trade-form-wrap");
  const cat = typeof catalogCache !== "undefined" ? catalogCache : [];
  const options = cat
    .map((c) => `<option value="${c.code}">${c.code} ${c.name}</option>`)
    .join("");

  const exitFieldsHtml = t.is_closed
    ? `
      <label class="f-label">返済日</label>
      <input id="ef-exit-date" type="date" class="f-input" value="${t.exit_date || ""}" />

      <label class="f-label">返済価格（円）</label>
      <input id="ef-exit-price" type="number" step="0.1" inputmode="decimal" class="f-input" value="${t.exit_price ?? ""}" />

      <label class="f-label">手数料＋金利の合計（円）</label>
      <input id="ef-fee" type="number" step="1" inputmode="numeric" class="f-input" value="${t.fee ?? 0}" />
    `
    : "";

  wrap.innerHTML = `
    <div class="card">
      <h3>記録を編集</h3>
      <label class="f-label">銘柄コード</label>
      <input id="ef-code" list="ef-code-list" class="f-input" value="${t.code}" />
      <datalist id="ef-code-list">${options}</datalist>

      <label class="f-label">取引種別</label>
      <select id="ef-type" class="f-input">
        <option value="margin_long" ${t.position_type === "margin_long" ? "selected" : ""}>信用買い</option>
        <option value="cash_long" ${t.position_type === "cash_long" ? "selected" : ""}>現物買い</option>
        <option value="margin_short" ${t.position_type === "margin_short" ? "selected" : ""}>信用売り</option>
      </select>

      <label class="f-label">建玉日</label>
      <input id="ef-date" type="date" class="f-input" value="${t.entry_date}" />

      <label class="f-label">約定価格（円）</label>
      <input id="ef-price" type="number" step="0.1" inputmode="decimal" class="f-input" value="${t.entry_price}" />

      <label class="f-label">株数</label>
      <input id="ef-qty" type="number" step="1" inputmode="numeric" class="f-input" value="${t.quantity}" />

      <label class="f-label">きっかけのアラートレベル（任意）</label>
      <select id="ef-level" class="f-input">${alertLevelOptionsHtml(t.alert_level)}</select>

      <label class="f-label">メモ（任意）</label>
      <input id="ef-memo" type="text" class="f-input" value="${(t.memo || "").replace(/"/g, "&quot;")}" />

      ${exitFieldsHtml}

      <div style="display:flex;gap:8px;margin-top:12px;">
        <button id="ef-save" class="btn-primary" style="flex:1;">保存</button>
        <button id="ef-cancel" class="toggle" style="flex:1;">やめる</button>
      </div>
    </div>`;

  document.getElementById("ef-cancel").addEventListener("click", () => (wrap.innerHTML = ""));
  document.getElementById("ef-save").addEventListener("click", () => saveEdit(t));
  wrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

async function saveEdit(original) {
  const code = document.getElementById("ef-code").value.trim();
  const price = parseFloat(document.getElementById("ef-price").value);
  const qty = parseInt(document.getElementById("ef-qty").value, 10);
  const levelRaw = document.getElementById("ef-level").value;

  if (!code || !(price > 0) || !(qty > 0)) {
    alert("銘柄コード・約定価格・株数は必須です");
    return;
  }

  const updates = {
    code,
    name: catalogName(code) || original.name,
    position_type: document.getElementById("ef-type").value,
    alert_level: levelRaw === "" ? null : parseFloat(levelRaw),
    entry_date: document.getElementById("ef-date").value,
    entry_price: price,
    quantity: qty,
    memo: document.getElementById("ef-memo").value || null,
  };

  if (original.is_closed) {
    const exitPrice = parseFloat(document.getElementById("ef-exit-price").value);
    if (!(exitPrice > 0)) {
      alert("返済価格を入力してください");
      return;
    }
    updates.exit_date = document.getElementById("ef-exit-date").value;
    updates.exit_price = exitPrice;
    updates.fee = parseInt(document.getElementById("ef-fee").value || "0", 10);
  }

  const btn = document.getElementById("ef-save");
  btn.disabled = true;
  btn.textContent = "保存中…";

  const { error } = await tsb.from("trade_record").update(updates).eq("id", original.id);

  if (error) {
    alert("保存に失敗しました: " + error.message);
    btn.disabled = false;
    btn.textContent = "保存";
    return;
  }
  document.getElementById("trade-form-wrap").innerHTML = "";
  await loadTrades();
}

async function deleteTrade(id) {
  if (!confirm("この記録を削除しますか？")) return;
  const { error } = await tsb.from("trade_record").delete().eq("id", id);
  if (error) {
    alert("削除に失敗しました: " + error.message);
    return;
  }
  await loadTrades();
}

// ---------- タブ連携（app.js には触らない） ----------
document.querySelector('nav button[data-tab="trades"]')?.addEventListener("click", loadTrades);

// 詳細画面から呼べるようにグローバル公開
window.openTradeFormFor = function (code, price, level) {
  document.querySelectorAll("nav button").forEach((b) => b.classList.remove("active"));
  document.querySelectorAll("section").forEach((s) => s.classList.remove("active"));
  document.querySelector('nav button[data-tab="trades"]').classList.add("active");
  document.getElementById("trades").classList.add("active");
  loadTrades().then(() => showTradeForm({ code, price, level }));
};
