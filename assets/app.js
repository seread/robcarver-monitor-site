/* robcarver17/reports 交易监控台 —— 纯原生 JS，无外部依赖。
   数据来源：data/store.js（window.RC_DATA）或 data/dataset.json（经 pipeline.serve 提供）。
   所有解析记录均可回溯到 commit sha + blob + 报告行号（ln）与质量标记（flags）。 */
(function () {
  'use strict';

  // ============================================================ 基础工具
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.prototype.slice.call(r.querySelectorAll(s));
  const esc = (s) => String(s === null || s === undefined ? '' : s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  const isNum = (v) => typeof v === 'number' && isFinite(v);
  const cleanZero = (v) => (Math.abs(v) < 1e-12 ? 0 : v);
  const n2 = (v, d = 2) => { if (!isNum(v)) v = Number(v); if (!isFinite(v)) return '—'; return cleanZero(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }); };
  const signed = (v, d = 2) => { if (v === null || v === undefined || v === '' || isNaN(v)) return '—'; const s = Number(v); return (s > 0 ? '+' : '') + n2(s, d); };
  const pc = (v, d = 2) => (v === null || v === undefined || v === '' || !isFinite(Number(v))) ? '—' : signed(v, d) + '%';
  const dirCls = (v) => { const s = Number(v); return s > 0 ? 'up' : (s < 0 ? 'down' : 'muted'); };
  const fmtBytes = (b) => { if (!isNum(b)) return '—'; if (b < 1024) return b + ' B'; if (b < 1048576) return (b / 1024).toFixed(1) + ' KB'; return (b / 1048576).toFixed(2) + ' MB'; };
  const dOnly = (s) => (s ? String(s).slice(0, 10) : '');
  const compactUsd = (v) => { const a = Math.abs(v); if (a >= 1e6) return '$' + (v / 1e6).toFixed(2) + 'M'; if (a >= 1e3) return '$' + (v / 1e3).toFixed(1) + 'k'; return '$' + n2(v, 0); };
  const clampDate = (s) => (s || '').slice(0, 10);
  const arr = (v) => Array.isArray(v) ? v : [];
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  const sum = (a, f) => a.reduce((s, x) => s + (Number(f ? f(x) : x) || 0), 0);
  const byNumDesc = (f) => (a, b) => (Number(f(b)) || 0) - (Number(f(a)) || 0);

  function hl(text, kw) {
    const s = String(text === null || text === undefined ? '' : text);
    if (!kw) return esc(s);
    const k = String(kw);
    const low = s.toLowerCase(), kl = k.toLowerCase();
    let out = '', i = 0;
    while (true) {
      const j = low.indexOf(kl, i);
      if (j < 0) { out += esc(s.slice(i)); break; }
      out += esc(s.slice(i, j)) + '<mark>' + esc(s.slice(j, j + k.length)) + '</mark>';
      i = j + k.length;
    }
    return out;
  }
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 2600);
  }
  const LEVEL_LABEL = { core: '核心交易报告', aux: '辅助诊断报告', extra: '偶发 / 占位文件', uncertain: '来源不确定产物' };
  const SEV_LABEL = { warn: '警告', info: '提示', none: '忽略' };
  const REPO = { owner: 'robcarver17', name: 'reports' };
  const GITHUB = 'https://github.com/robcarver17/reports';

  // ============================================================ 全局状态
  const S = {
    data: null, idx: null, meta: null, served: false, hosted: false, tab: 'overview',
    filters: { from: '', to: '', inst: '', kw: '' },
    status: null, dataSha: null, limits: {}, repSel: 'pnl', drawerOpen: false,
  };
  const LIMIT_DEFAULT = { timeline: 150, trades: 300, quality: 300, tmp: 150, repver: 60 };

  // ============================================================ 索引构建
  function pathRid(D) {
    const map = {};
    for (const p of D.paths) {
      let rid = 'unknown';
      for (const r of D.reports) {
        if (r.id === 'tempfile') { if (p.indexOf(r.file) === 0) { rid = 'tempfile'; break; } }
        else if (r.file === p) { rid = r.id; break; }
      }
      map[p] = rid;
    }
    return map;
  }

  function buildIndex(D) {
    const commits = D.commits || [];
    const pRid = pathRid(D);
    const catByRid = {}; for (const r of D.reports) catByRid[r.id] = r;

    // ---- 交易（按 oid 去重，保留最新一次出现；记录重复次数）
    const oidCount = {};
    for (const c of commits) for (const r of arr(c.rec && c.rec.trades && c.rec.trades.list)) oidCount[r.oid] = (oidCount[r.oid] || 0) + 1;
    const seen = new Set(), trades = [];
    let rawTradeRows = 0, multilLeg = 0;
    for (const c of commits) for (const r of arr(c.rec && c.rec.trades && c.rec.trades.list)) {
      rawTradeRows++;
      if (r.legs) multilLeg++;
      if (seen.has(r.oid)) continue;
      seen.add(r.oid);
      const t = { r, c, oid: r.oid, code: r.code, date: dOnly(r.fill_dt || c.date), dup: oidCount[r.oid] || 1 };
      trades.push(t);
    }
    trades.sort((a, b) => String(b.r.fill_dt || '').localeCompare(String(a.r.fill_dt || '')) || (b.oid - a.oid));

    // ---- 损益 / 风险时间序列（按日期去重，保留较新提交；数组按 旧→新）
    const pnlMap = new Map(), riskMap = new Map();
    for (let i = commits.length - 1; i >= 0; i--) {
      const c = commits[i], d = dOnly(c.date), rec = c.rec || {};
      const p = rec.pnl;
      if (p && typeof p.total === 'number') pnlMap.set(d, { d, c, total: p.total, fut: p.futures, res: p.residual });
      const rk = rec.risk;
      if (rk && typeof rk.total_risk === 'number') riskMap.set(d, { d, c, tr: rk.total_risk, margin: rk.margin_pct, cap: rk.capital });
    }
    const pnl = Array.from(pnlMap.values()).sort((a, b) => a.d.localeCompare(b.d));
    const risk = Array.from(riskMap.values()).sort((a, b) => a.d.localeCompare(b.d));

    // ---- 各报告的历史版本（新→旧）
    const repVersions = {};
    for (const c of commits) {
      for (const f of arr(c.files)) {
        const path = D.paths[f[0]], rid = pRid[path], st = f[1];
        if (rid === 'unknown' || st === 'D') continue;
        if (!repVersions[rid]) repVersions[rid] = [];
        repVersions[rid].push({ sha: c.sha, short: c.short, date: c.date, blob: f[2], size: f[3], path, st });
      }
    }

    // ---- 最新风险持仓快照
    let latestRisk = null, latestPnl = null, latestTrades = null, latestReconcile = null, latestRoll = null, latestStatus = null;
    for (const c of commits) {
      const rec = c.rec || {};
      if (!latestRisk && rec.risk && rec.risk.instruments && Object.keys(rec.risk.instruments).length) latestRisk = c;
      if (!latestPnl && rec.pnl && typeof rec.pnl.total === 'number') latestPnl = c;
      if (!latestTrades && rec.trades && arr(rec.trades.list).length) latestTrades = c;
      if (!latestReconcile && rec.reconcile) latestReconcile = c;
      if (!latestRoll && rec.roll) latestRoll = c;
      if (!latestStatus && rec.status) latestStatus = c;
      if (latestRisk && latestPnl && latestTrades && latestReconcile && latestRoll && latestStatus) break;
    }
    return {
      pRid, catByRid, trades, oidCount, rawTradeRows, multilLeg, pnl, risk, repVersions,
      latestRisk, latestPnl, latestTrades, latestReconcile, latestRoll, latestStatus,
      tradeByOid: new Map(trades.map((t) => [t.oid, t])),
      commitBySha: new Map(commits.map((c) => [c.sha, c])),
    };
  }

  // ============================================================ 图表
  function svgWrap(W, H, inner) {
    return '<div class="chart"><svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet" role="img">' + inner + '</svg></div>';
  }
  function niceDate(t) { const d = new Date(t); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); }
  function lineChart(opt) {
    const W = 680, H = opt.h || 210, P = { l: 58, r: 14, t: 12, b: 26 };
    const series = arr(opt.series).filter((s) => arr(s.pts).length);
    if (!series.length) return '<div class="chart-empty">暂无数据</div>';
    let all = []; series.forEach((s) => s.pts.forEach((p) => all.push(p)));
    let y0 = Math.min.apply(null, all.map((p) => p[1])), y1 = Math.max.apply(null, all.map((p) => p[1]));
    if (opt.zero !== false) { y0 = Math.min(y0, 0); y1 = Math.max(y1, 0); }
    if (y0 === y1) { y0 -= 1; y1 += 1; }
    const pad = (y1 - y0) * 0.08; y0 -= pad; y1 += pad;
    const ts = all.map((p) => p[0]); const t0 = Math.min.apply(null, ts), t1 = Math.max.apply(null, ts);
    const X = (t) => t1 === t0 ? (P.l + (W - P.l - P.r) / 2) : (P.l + (t - t0) / (t1 - t0) * (W - P.l - P.r));
    const Y = (v) => H - P.b - (v - y0) / (y1 - y0) * (H - P.t - P.b);
    const fmt = opt.fmt || ((v) => n2(v, 1));
    let out = '';
    for (let i = 0; i <= 4; i++) {
      const v = y0 + (y1 - y0) * i / 4, y = Y(v);
      out += '<line x1="' + P.l + '" x2="' + (W - P.r) + '" y1="' + y + '" y2="' + y + '" stroke="var(--line)" stroke-width="1"/>';
      out += '<text x="' + (P.l - 6) + '" y="' + (y + 3.5) + '" text-anchor="end" font-size="10.5" fill="var(--muted)">' + esc(fmt(v)) + '</text>';
    }
    const nT = (t0 === t1) ? 1 : 5;
    for (let i = 0; i < nT; i++) {
      const t = t0 === t1 ? t0 : t0 + (t1 - t0) * i / (nT - 1);
      const anchor = i === 0 ? 'start' : (i === nT - 1 ? 'end' : 'middle');
      out += '<text x="' + X(t).toFixed(1) + '" y="' + (H - 8) + '" text-anchor="' + anchor + '" font-size="10.5" fill="var(--muted)">' + niceDate(t) + '</text>';
    }
    if (y0 < 0 && y1 > 0) out += '<line x1="' + P.l + '" x2="' + (W - P.r) + '" y1="' + Y(0) + '" y2="' + Y(0) + '" stroke="var(--muted)" stroke-dasharray="3 3" stroke-width="1"/>';
    series.forEach((s, si) => {
      const col = s.color || ('var(--s' + ((si % 6) + 1) + ')');
      const d = s.pts.map((p, j) => (j ? 'L' : 'M') + X(p[0]).toFixed(1) + ',' + Y(p[1]).toFixed(1)).join(' ');
      if (opt.area && series.length === 1) {
        const base = Y(Math.max(0, y0));
        out += '<path d="' + d + ' L' + X(s.pts[s.pts.length - 1][0]).toFixed(1) + ',' + base + ' L' + X(s.pts[0][0]).toFixed(1) + ',' + base + ' Z" fill="' + col + '" opacity="0.10"/>';
      }
      out += '<path d="' + d + '" fill="none" stroke="' + col + '" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>';
      if (s.pts.length <= 140) s.pts.forEach((p) => {
        out += '<circle cx="' + X(p[0]).toFixed(1) + '" cy="' + Y(p[1]).toFixed(1) + '" r="2" fill="' + col + '"><title>' + esc(s.name + ' ' + new Date(p[0]).toISOString().slice(0, 10) + ': ' + fmt(p[1])) + '</title></circle>';
      });
    });
    const legend = series.length > 1 ? '<div class="legend">' + series.map((s, i) => '<span><i style="background:' + (s.color || ('var(--s' + ((i % 6) + 1) + ')')) + '"></i>' + esc(s.name) + '</span>').join('') + '</div>' : '';
    return svgWrap(W, H, out) + legend;
  }
  function barChart(pts, opt) {
    opt = opt || {};
    const W = 680, H = opt.h || 150, P = { l: 58, r: 14, t: 10, b: 24 };
    if (!pts.length) return '<div class="chart-empty">暂无数据</div>';
    const vs = pts.map((p) => p[1]);
    let y0 = Math.min(0, Math.min.apply(null, vs)), y1 = Math.max(0, Math.max.apply(null, vs));
    if (y0 === y1) { y0 = -1; y1 = 1; }
    const pad = (y1 - y0) * 0.1; y0 -= pad; y1 += pad;
    const Y = (v) => H - P.b - (v - y0) / (y1 - y0) * (H - P.t - P.b);
    const plotW = W - P.l - P.r, bw = Math.max(1, plotW / pts.length * 0.72);
    let out = '';
    for (let i = 0; i <= 4; i++) {
      const v = y0 + (y1 - y0) * i / 4, y = Y(v);
      out += '<line x1="' + P.l + '" x2="' + (W - P.r) + '" y1="' + y + '" y2="' + y + '" stroke="var(--line)" stroke-width="1"/>';
      out += '<text x="' + (P.l - 6) + '" y="' + (y + 3.5) + '" text-anchor="end" font-size="10.5" fill="var(--muted)">' + n2(v, 1) + '</text>';
    }
    const yz = Y(0);
    pts.forEach((p, i) => {
      const x = P.l + i * (plotW / pts.length) + (plotW / pts.length - bw) / 2;
      const y = Y(p[1]); const top = Math.min(y, yz), h = Math.max(0.6, Math.abs(y - yz));
      const col = p[1] >= 0 ? 'var(--up)' : 'var(--down)';
      out += '<rect x="' + x.toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + h.toFixed(1) + '" fill="' + col + '" opacity="0.8"><title>' + esc(p[0] + ': ' + signed(p[1], 3) + '%') + '</title></rect>';
    });
    const idxs = pts.length > 1 ? [0, Math.floor((pts.length - 1) / 2), pts.length - 1] : [0];
    idxs.forEach((i, k) => {
      const x = P.l + i * (plotW / pts.length) + (plotW / pts.length) / 2;
      const anchor = k === 0 ? 'start' : (k === idxs.length - 1 ? 'end' : 'middle');
      out += '<text x="' + x.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="' + anchor + '" font-size="10.5" fill="var(--muted)">' + esc(dOnly(pts[i][0])) + '</text>';
    });
    return svgWrap(W, H, out);
  }

  // ============================================================ 筛选
  function commitMatch(c) {
    const f = S.filters, d = dOnly(c.date);
    if (f.from && d < f.from) return false;
    if (f.to && d > f.to) return false;
    const rec = c.rec || {};
    if (f.inst) {
      const has = (rec.risk && rec.risk.instruments && rec.risk.instruments[f.inst]) ||
        arr(rec.trades && rec.trades.list).some((t) => t.code === f.inst) ||
        (rec.pnl && rec.pnl.by_instrument && (f.inst in rec.pnl.by_instrument)) ||
        arr(rec.roll && rec.roll.active).some((x) => x[0] === f.inst) ||
        arr(rec.reconcile && rec.reconcile.opt_breaks).some((x) => x[0] === f.inst);
      if (!has) return false;
    }
    if (f.kw) {
      const k = f.kw.toLowerCase();
      const hay = [c.short, c.sha, c.subject, Object.keys(rec).join(' '), arr(c.q).join(' '),
        arr(c.files).map((x) => S.data.paths[x[0]]).join(' ')].join(' ').toLowerCase();
      if (hay.indexOf(k) < 0) return false;
    }
    return true;
  }
  function inRange(d) {
    const f = S.filters; d = clampDate(d);
    if (f.from && d < f.from) return false;
    if (f.to && d > f.to) return false;
    return true;
  }
  function filterNote(total, shown) {
    return '筛选后 ' + shown + ' / ' + total + ' 条';
  }

  // ============================================================ 通用渲染片段
  function kpi(k, v, s, vcls) {
    return '<div class="kpi"><div class="k">' + esc(k) + '</div><div class="v ' + (vcls || '') + '">' + v + '</div>' + (s ? '<div class="s">' + s + '</div>' : '') + '</div>';
  }
  function chip(code, sev) {
    const def = obj((S.data.flag_defs || {})[code]);
    return '<span class="chip ' + (sev || '') + '" title="' + esc(def.desc || '') + '">' + esc(def.label || code) + '</span>';
  }
  function rawLink(path, blob, sha, text) {
    if (S.served) return '<a href="/api/report?blob=' + encodeURIComponent(blob) + '&amp;path=' + encodeURIComponent(path) + '" target="_blank" rel="noopener">' + esc(text || '原始文件') + '</a>';
    if (sha) return '<a href="' + GITHUB + '/blob/' + sha + '/' + path.split('/').map(encodeURIComponent).join('/') + '" target="_blank" rel="noopener">' + esc(text || 'GitHub 原始文件') + '</a>';
    return '<span class="muted">' + esc(text || '原始文件') + '</span>';
  }
  function ghBlobLink(path, sha, text) {
    return '<a href="' + GITHUB + '/blob/' + sha + '/' + path.split('/').map(encodeURIComponent).join('/') + '" target="_blank" rel="noopener">' + esc(text || 'GitHub') + '</a>';
  }
  function commitLink(c) {
    return '<a href="' + GITHUB + '/commit/' + c.sha + '" target="_blank" rel="noopener" class="mono">' + esc(c.short) + '</a>';
  }
  function tbl(headers, rowsHtml, opts) {
    opts = opts || {};
    return '<div class="tbl-wrap"' + (opts.style ? ' style="' + opts.style + '"' : '') + '><table class="tbl"><thead><tr>' +
      headers.map((h) => '<th' + (h.n ? ' class="num"' : '') + '>' + esc(h.t !== undefined ? h.t : h) + '</th>').join('') +
      '</tr></thead><tbody>' + rowsHtml + '</tbody></table></div>';
  }
  function moreBtn(kind, shown, total) {
    if (shown >= total) return '';
    return '<div style="text-align:center;padding:10px"><button class="btn" data-act="more" data-kind="' + kind + '">显示更多（已显示 ' + shown + ' / ' + total + '）</button></div>';
  }
  function filterKpiNote() {
    const f = S.filters;
    const parts = [];
    if (f.from || f.to) parts.push('时间 ' + (f.from || '起始') + ' ~ ' + (f.to || '最新'));
    if (f.inst) parts.push('品种 ' + f.inst);
    if (f.kw) parts.push('关键词“' + f.kw + '”');
    return parts.length ? '当前筛选：' + parts.join('，') : '未筛选（全量历史）';
  }

  // ============================================================ 总览
  function viewOverview() {
    const D = S.data, m = D.meta, ix = S.idx;
    const lastPnl = ix.pnl.length ? ix.pnl[ix.pnl.length - 1] : null;
    const lastRisk = ix.risk.length ? ix.risk[ix.risk.length - 1] : null;
    const tradeRows = ix.pnl.length ? ix.pnl[ix.pnl.length - 1].c : D.commits[0];
    const latestRec = (D.commits[0] && D.commits[0].rec) || {};
    let cumPct = 0; if (ix.pnl.length) { let eq = 1; for (const p of ix.pnl) eq *= (1 + p.total / 100); cumPct = (eq - 1) * 100; }
    const uniqTrades = ix.trades.length;
    const warn = m.counts ? m.counts.quality_warn : 0, info = m.counts ? m.counts.quality_info : 0;

    let h = '';
    h += '<div class="grid k6 section">' +
      kpi('最新提交', esc(dOnly(m.head_date)), '<span class="mono">' + esc(m.head_short || '') + '</span> · ' + esc(m.repo ? m.repo.branch : '')) +
      kpi('监控提交', n2(m.counts ? m.counts.commits : 0, 0), esc(dOnly(m.first_date)) + ' → ' + esc(dOnly(m.head_date))) +
      kpi('最新账户资金', lastRisk && isNum(lastRisk.cap) ? '$' + n2(lastRisk.cap, 0) : '—', lastRisk ? '风险报告 ' + esc(lastRisk.d) + ' · 保证金 ' + (isNum(lastRisk.margin) ? n2(lastRisk.margin, 1) + '%' : '—') : '') +
      kpi('最新日损益', lastPnl ? pc(lastPnl.total, 3) : '—', lastPnl ? esc(lastPnl.d) + ' · 期货 ' + pc(lastPnl.fut, 3) + ' / 残差 ' + pc(lastPnl.res, 3) : '', lastPnl ? dirCls(lastPnl.total) : '') +
      kpi('累计收益（复利）', '<span class="' + dirCls(cumPct) + '">' + pc(cumPct, 1) + '</span>', '自 ' + esc(ix.pnl.length ? ix.pnl[0].d : '—') + ' 起 ' + ix.pnl.length + ' 个交易日') +
      kpi('已记录订单', n2(uniqTrades, 0), '原始行 ' + n2(ix.rawTradeRows, 0) + ' · 多腿移仓 ' + n2(ix.multilLeg, 0) + ' · 重复 oid ' + (ix.rawTradeRows - uniqTrades)) +
      '</div>';

    if (warn > 0) {
      h += '<div class="banner warn section">数据质量：<b>' + warn + '</b> 项警告、' + info + ' 项提示（含缺失报告推断）。' +
        ' <button class="btn sm" data-act="tab" data-tab="quality">查看数据质量</button></div>';
    }

    // 图表
    const cum = []; { let eq = 1; for (const p of ix.pnl) { eq *= (1 + p.total / 100); cum.push([Date.parse(p.d), (eq - 1) * 100]); } }
    const capPts = ix.risk.filter((r) => isNum(r.cap)).map((r) => [Date.parse(r.d), r.cap]);
    const riskPts = ix.risk.filter((r) => isNum(r.tr)).map((r) => [Date.parse(r.d), r.tr]);
    const margPts = ix.risk.filter((r) => isNum(r.margin)).map((r) => [Date.parse(r.d), r.margin]);
    const barPts = ix.pnl.slice(-120).map((p) => [p.d, p.total]);
    h += '<div class="grid k2 section">' +
      '<div class="card"><h3 style="margin:0 0 6px;font-size:13.5px">累计收益率（%） <span class="hint muted small">日度损益复利，最新 ' + pc(cumPct, 2) + '</span></h3>' + lineChart({ series: [{ name: '累计收益 %', pts: cum, color: 'var(--s1)' }], area: true, zero: false, fmt: (v) => n2(v, 0) + '%' }) + '</div>' +
      '<div class="card"><h3 style="margin:0 0 6px;font-size:13.5px">账户资金（USD） <span class="hint muted small">取自 Risk_report 的 capital 列</span></h3>' + lineChart({ series: [{ name: '账户资金', pts: capPts, color: 'var(--s2)' }], zero: false, fmt: compactUsd }) + '</div>' +
      '</div>';
    h += '<div class="grid k2 section">' +
      '<div class="card"><h3 style="margin:0 0 6px;font-size:13.5px">每日总损益（%） <span class="hint muted small">最近 120 个交易日，红涨绿跌</span></h3>' + barChart(barPts) + '</div>' +
      '<div class="card"><h3 style="margin:0 0 6px;font-size:13.5px">总风险与保证金占用（% 资金）</h3>' + lineChart({ series: [{ name: '总风险 %', pts: riskPts, color: 'var(--s3)' }, { name: '保证金占用 %', pts: margPts, color: 'var(--s4)' }], zero: true, fmt: (v) => n2(v, 0) + '%' }) + '</div>' +
      '</div>';

    // 最新报告要点
    const p = latestRec.pnl || {}, rk = latestRec.risk || {}, tr = latestRec.trades || {}, rc = latestRec.reconcile || {}, roll = latestRec.roll || {}, st = latestRec.status || {};
    let pnlTop = Object.entries(obj(p.by_instrument)).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 6);
    let pnlRows = pnlTop.map((kv) => '<tr><td>' + esc(kv[0]) + '</td><td class="num ' + dirCls(kv[1]) + '">' + pc(kv[1], 2) + '</td></tr>').join('') || '<tr><td colspan="2" class="muted">—</td></tr>';
    let assetRows = Object.entries(obj(rk.by_asset)).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map((kv) => '<tr><td>' + esc(kv[0]) + '</td><td class="num">' + n2(kv[1], 1) + '%</td></tr>').join('') || '<tr><td colspan="2" class="muted">—</td></tr>';
    let pnlAsset = Object.entries(obj(p.by_asset)).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map((kv) => '<span class="chip">' + esc(kv[0]) + ' <b class="' + dirCls(kv[1]) + '">' + pc(kv[1], 2) + '</b></span>').join('') || '<span class="muted">—</span>';
    const latestC = D.commits[0];
    h += '<div class="section"><h3>最新一份报告要点 <span class="hint">提交 ' + esc(latestC ? latestC.short : '') + ' · ' + esc(latestC ? dOnly(latestC.date) : '') + '　<button class="btn sm" data-act="commit" data-sha="' + esc(latestC ? latestC.sha : '') + '">查看本次提交全部解析</button></span></h3>' +
      '<div class="grid k3">' +
      '<div class="card"><div class="muted small" style="margin-bottom:4px">每日损益报告 P&L_report</div>' +
      '<div style="font-size:22px;font-weight:680" class="' + dirCls(p.total) + '">' + pc(p.total, 3) + '</div>' +
      '<div class="small muted" style="margin-bottom:8px">期货 ' + pc(p.futures, 3) + ' · 残差 ' + pc(p.residual, 3) + (p.produced ? ' · 生成于 ' + esc(p.produced) : '') + '</div>' +
      '<div class="small" style="margin-bottom:6px">按资产：' + pnlAsset + '</div>' +
      tbl(['品种（按绝对影响）', { t: '损益 %', n: true }], pnlRows, { style: 'border:0' }) + '</div>' +
      '<div class="card"><div class="muted small" style="margin-bottom:4px">风险报告 Risk_report</div>' +
      '<div style="font-size:22px;font-weight:680">' + (isNum(rk.total_risk) ? n2(rk.total_risk, 1) + '%' : '—') + ' <small class="muted" style="font-size:12px;font-weight:400">总风险（占资金）</small></div>' +
      '<div class="small muted" style="margin-bottom:8px">账户资金 ' + (isNum(rk.capital) ? '$' + n2(rk.capital, 0) : '—') + ' · 保证金 ' + (isNum(rk.margin_pct) ? n2(rk.margin_pct, 1) + '%' : '—') + ' · 持仓 ' + Object.keys(obj(rk.instruments)).length + ' 个品种</div>' +
      tbl(['资产类别', { t: '风险占比 %', n: true }], assetRows, { style: 'border:0' }) + '</div>' +
      '<div class="card"><div class="muted small" style="margin-bottom:4px">成交、对账与运行状态</div>' +
      '<div class="small" style="line-height:2">' +
      '成交：' + (tr.no_trades ? '<span class="chip">无交易</span>' : '<b>' + arr(tr.list).length + '</b> 笔订单') + (tr.produced ? ' <span class="muted">' + esc(tr.produced) + '</span>' : '') + '<br>' +
      '对账差异：' + (rc.breaks ? 'Optimal≠Actual ' + arr(rc.breaks.optimal_actual).length + ' · Instrument≠Contract ' + arr(rc.breaks.instrument_contract).length + ' · Broker≠Contract ' + arr(rc.breaks.broker_contract).length : '—') + '<br>' +
      '移仓中：' + (arr(roll.active).length ? arr(roll.active).map((x) => '<span class="chip">' + esc(x[0]) + ' ' + esc(x[1]) + '</span>').join('') : '<span class="muted">无</span>') + '<br>' +
      '锁定品种：' + (arr(st.locked).length ? arr(st.locked).map((x) => '<span class="chip">' + esc(x) + '</span>').join('') : '<span class="muted">无</span>') + ' · 延迟方法 ' + (st.n_delayed_methods || 0) + ' 个<br>' +
      '策略回测：' + (latestRec.strategy && latestRec.strategy.strategy ? esc(latestRec.strategy.strategy) + ' @ ' + esc(latestRec.strategy.backtest_ts || '') : '—') +
      '</div></div></div></div>';

    // 最近提交
    const recs = D.commits.slice(0, 12).map((c) => timelineRow(c)).join('');
    h += '<div class="section"><h3>最近提交 <span class="hint"><button class="btn sm" data-act="tab" data-tab="timeline">全部 ' + D.commits.length + ' 次提交</button></span></h3>' +
      '<div class="tbl-wrap">' + recs + '</div></div>';

    h += '<div class="note">数据生成于 ' + esc(m.generated_at || '') + ' · 构建模式 ' + esc(m.build_mode || '') + ' · 数据集 SHA-256 <span class="mono">' + esc((S.meta && S.meta.dataset_sha256 || '').slice(0, 16)) + '…</span>。' +
      '本页全部内容来自仓库中自动提交的文本/PDF 报告，原样保留解析结果与来源（commit / blob / 行号 / 质量标记）。</div>';
    return h;
  }

  // ============================================================ 时间线
  function timelineRow(c) {
    const hl_ = c.hl || {};
    const chips = arr(c.q).slice(0, 4).map((q) => chip(q, (S.data.flag_defs[q] || {}).sev === 'info' ? 'info' : 'warn')).join('') + (arr(c.q).length > 4 ? '<span class="chip">+' + (arr(c.q).length - 4) + '</span>' : '');
    const files = arr(c.files);
    const nReports = files.filter((f) => { const r = S.idx.pRid[S.data.paths[f[0]]]; return r && r !== 'unknown' && r !== 'tempfile'; }).length;
    const metrics = [];
    if (isNum(hl_.pnl)) metrics.push('<span class="' + dirCls(hl_.pnl) + '">' + pc(hl_.pnl, 3) + '</span>');
    if (isNum(hl_.cap)) metrics.push('$' + n2(hl_.cap, 0));
    if (isNum(hl_.tr)) metrics.push(hl_.tr + ' 笔');
    if (isNum(hl_.brk) && hl_.brk > 0) metrics.push('差异 ' + hl_.brk);
    return '<div class="timeline-item" data-act="commit" data-sha="' + esc(c.sha) + '">' +
      '<div class="dt mono">' + esc(dOnly(c.date)) + '</div>' +
      '<div class="sha mono">' + esc(c.short) + '</div>' +
      '<div class="mid"><div class="mt">' + esc(c.subject) + ' <span class="muted small">· ' + nReports + ' 份报告 / ' + files.length + ' 个文件</span></div>' +
      '<div class="mh">' + chips + '</div></div>' +
      '<div class="rt">' + metrics.join(' <span class="muted">·</span> ') + '</div></div>';
  }
  function viewTimeline() {
    const all = S.data.commits, list = all.filter(commitMatch);
    const lim = S.limits.timeline || LIMIT_DEFAULT.timeline;
    const shown = list.slice(0, lim);
    let h = '<div class="toolbar"><span class="muted small">' + esc(filterNote(all.length, list.length)) + ' · ' + esc(filterKpiNote()) + '</span></div>';
    if (!list.length) return h + '<div class="empty">没有符合筛选条件的提交</div>';
    h += '<div class="tbl-wrap">' + shown.map(timelineRow).join('') + '</div>' + moreBtn('timeline', shown.length, list.length);
    return h;
  }

  // ============================================================ 交易历史
  function tradeMatches(t) {
    const f = S.filters, r = t.r;
    if (f.from && t.date < f.from) return false;
    if (f.to && t.date > f.to) return false;
    if (f.inst && r.code !== f.inst) return false;
    if (f.kw) {
      const k = f.kw.toLowerCase();
      const hay = [r.oid, r.code, r.strat, r.contract, r.fill_dt, r.price, arr(r.legs).join(',')].join(' ').toLowerCase();
      if (hay.indexOf(k) < 0) return false;
    }
    return true;
  }
  function tradeDirectionCell(r) {
    const f = Number(r.fill);
    const side = f > 0 ? '买' : (f < 0 ? '卖' : '—');
    let s = '<span class="chip ' + (f > 0 ? 'buy' : (f < 0 ? 'sell' : '')) + '">' + side + ' ' + (isNum(r.fill) ? Math.abs(f) : '') + '</span>';
    if (r.legs && r.legs.length) s += '<div class="muted" style="font-size:11px">腿 ' + esc(arr(r.legs).join(' / ')) + '<br>' + esc(String(r.contract || '').replace(/,/g, ' / ')) + '</div>';
    else s += ' <span class="muted mono" style="font-size:11.5px">' + esc(r.contract || '') + '</span>';
    return s;
  }
  function slipTotal(r) {
    if (arr(r.sc).length) return r.sc[r.sc.length - 1];
    return null;
  }
  function viewTrades() {
    const ix = S.idx;
    const list = ix.trades.filter(tradeMatches);
    const lim = S.limits.trades || LIMIT_DEFAULT.trades;
    const shown = list.slice(0, lim);

    const buyLots = sum(list.filter((t) => Number(t.r.fill) > 0), (t) => Math.abs(Number(t.r.fill)));
    const sellLots = sum(list.filter((t) => Number(t.r.fill) < 0), (t) => Math.abs(Number(t.r.fill)));
    const dupN = list.filter((t) => t.dup > 1).length;
    const codes = new Set(list.map((t) => t.code));

    // 汇总
    const agg = (keyFn, label) => {
      const m = new Map();
      for (const t of list) {
        const k = keyFn(t); if (k === null || k === undefined) continue;
        let o = m.get(k); if (!o) { o = { k, n: 0, buy: 0, sell: 0, slip: 0, slipN: 0, days: new Set() }; m.set(k, o); }
        o.n++; o.days.add(t.date);
        const f = Number(t.r.fill) || 0; if (f > 0) o.buy += f; else o.sell += -f;
        const s = slipTotal(t.r); if (isNum(s)) { o.slip += s; o.slipN++; }
      }
      return Array.from(m.values()).sort((a, b) => b.n - a.n);
    };
    const byCode = agg((t) => t.code);
    const byStrat = agg((t) => t.r.strat);
    const byMonth = agg((t) => (t.date || '').slice(0, 7)).sort((a, b) => b.k.localeCompare(a.k));
    const aggTbl = (rows, label, nKey) => tbl([label, { t: '订单数', n: true }, { t: '买入手数', n: true }, { t: '卖出手数', n: true }, { t: '涉及天数', n: true }, { t: '滑点合计（本币）', n: true }],
      rows.slice(0, 15).map((o) => '<tr><td>' + esc(o.k) + '</td><td class="num">' + o.n + '</td><td class="num">' + n2(o.buy, 0) + '</td><td class="num">' + n2(o.sell, 0) + '</td><td class="num">' + o.days.size + '</td><td class="num ' + dirCls(o.slip) + '">' + (o.slipN ? signed(o.slip, 2) : '—') + '</td></tr>').join('') +
      (rows.length > 15 ? '<tr><td colspan="6" class="muted">… 其余 ' + (rows.length - 15) + ' 组未列出（可用筛选缩小范围）</td></tr>' : ''), nKey);

    let h = '';
    h += '<div class="grid k6 section">' +
      kpi('筛选后订单', n2(list.length, 0), '全部唯一订单 ' + n2(ix.trades.length, 0) + ' · 原始行 ' + n2(ix.rawTradeRows, 0)) +
      kpi('涉及品种', n2(codes.size, 0), '策略 ' + byStrat.length + ' 个') +
      kpi('买入手数', n2(buyLots, 0), '按 fill 字段绝对值') +
      kpi('卖出手数', n2(sellLots, 0), '') +
      kpi('多腿移仓单', n2(list.filter((t) => t.r.legs).length, 0), '`_ROLL_PSEUDO_STRATEGY` 双腿合约') +
      kpi('跨报告重复 oid', n2(dupN, 0), '同一 oid 在多份报告出现，已去重展示') +
      '</div>';
    h += '<div class="banner section">口径：按订单号 <span class="mono">oid</span> 去重，同一订单在多份 Trade_report 重复出现时保留<b>最新</b>一份（全量 ' + ix.rawTradeRows + ' 行 → ' + ix.trades.length + ' 笔唯一订单）。' +
      '滑点合计取每笔订单「Slippage (In base currency)」的 <span class="mono">total_trading_cash</span>；延迟取 Delays 表的 <span class="mono">delay_s</span>（提交→成交秒数）。' +
      '旧版报告（2022 年部分日期）不含延迟/滑点列，显示为 “—”。' +
      (list.length !== ix.trades.length ? ' 当前列表为筛选结果。' : '') + '</div>';

    h += '<div class="section"><h3>汇总 <span class="hint">基于当前筛选结果</span></h3><div class="grid k3">' +
      '<details class="acc" open><summary>按品种 <span class="muted">Top 15 / ' + byCode.length + '</span></summary>' + aggTbl(byCode, '品种', 'code') + '</details>' +
      '<details class="acc"><summary>按策略 <span class="muted">' + byStrat.length + '</span></summary>' + aggTbl(byStrat, '策略', 'strat') + '</details>' +
      '<details class="acc"><summary>按月份 <span class="muted">' + byMonth.length + '</span></summary>' + aggTbl(byMonth, '月份', 'month') + '</details>' +
      '</div></div>';

    h += '<div class="section"><h3>订单明细 <span class="hint">' + esc(filterNote(ix.trades.length, list.length)) + ' · 点击行查看完整字段与来源报告</span></h3>';
    if (!list.length) { h += '<div class="empty">没有符合条件的交易记录</div></div>'; return h; }
    const rows = shown.map((t) => {
      const r = t.r, s = slipTotal(r);
      return '<tr class="click" data-act="trade" data-oid="' + esc(r.oid) + '">' +
        '<td class="mono">' + esc(r.fill_dt || t.date) + '</td>' +
        '<td class="mono">' + esc(r.oid) + (t.dup > 1 ? ' <span class="chip warn" title="该订单号在 ' + t.dup + ' 份报告中出现">×' + t.dup + '</span>' : '') + '</td>' +
        '<td><b>' + esc(r.code) + '</b>' + (t.r.legs ? ' <span class="chip info">移仓</span>' : '') + '</td>' +
        '<td class="small">' + esc(r.strat || '') + '</td>' +
        '<td class="mono small">' + esc(r.contract || '') + '</td>' +
        '<td>' + tradeDirectionCell(r) + '</td>' +
        '<td class="num mono">' + (isNum(r.price) ? n2(r.price, r.price < 10 ? 4 : 2) : '—') + '</td>' +
        '<td class="num">' + (isNum(r.delay_s) ? n2(r.delay_s, 2) : '—') + '</td>' +
        '<td class="num ' + dirCls(s) + '">' + (isNum(s) ? signed(s, 2) : '—') + '</td>' +
        '<td class="mono small">' + esc(t.c.short) + ' <span class="muted">' + esc(t.date) + '</span></td>' +
        '</tr>';
    }).join('');
    h += tbl(['成交时间', '订单号', '品种', '策略', '合约', '方向 / 手数', { t: '成交价', n: true }, { t: '延迟 s', n: true }, { t: '滑点合计', n: true }, '来源提交'], rows);
    h += moreBtn('trades', shown.length, list.length) + '</div>';
    return h;
  }

  // ============================================================ 持仓与风险
  function viewPositions() {
    const D = S.data, ix = S.idx;
    const c = ix.latestRisk;
    if (!c) return '<div class="empty">暂无风险报告数据</div>';
    const rk = c.rec.risk, inst = obj(rk.instruments), keys = D.docs.meta.risk_row_keys || ['pos', 'price', 'exp_pct', 'risk_pct', 'cexp', 'arpc', 'apct', 'psb'];
    const f = S.filters;
    let rows = Object.entries(inst).map(([code, v]) => {
      const m = obj(D.instruments[code]);
      return { code, pos: v[0], price: v[1], exp: v[2], risk: v[3], cexp: v[4], arpc: v[5], apct: v[6], psb: v[7], meta: m };
    });
    const allN = rows.length;
    if (f.inst) rows = rows.filter((x) => x.code === f.inst);
    if (f.kw) { const k = f.kw.toLowerCase(); rows = rows.filter((x) => [x.code, x.meta.n, x.meta.a].join(' ').toLowerCase().indexOf(k) >= 0); }
    rows.sort((a, b) => Math.abs(Number(b.risk) || 0) - Math.abs(Number(a.risk) || 0));
    const longN = rows.filter((x) => Number(x.pos) > 0).length, shortN = rows.filter((x) => Number(x.pos) < 0).length;
    const grossExp = sum(rows, (x) => Math.abs(Number(x.exp) || 0));
    const byAsset = obj(rk.by_asset), betaA = obj(rk.beta_asset), betaP = obj(rk.beta_portfolio);

    let h = '';
    h += '<div class="grid k6 section">' +
      kpi('总风险', isNum(rk.total_risk) ? n2(rk.total_risk, 1) + '%' : '—', '占账户资金 · 报告 ' + esc(dOnly(c.date))) +
      kpi('账户资金', isNum(rk.capital) ? '$' + n2(rk.capital, 0) : '—', 'Risk_report capital 列') +
      kpi('保证金占用', isNum(rk.margin_pct) ? n2(rk.margin_pct, 1) + '%' : '—', '') +
      kpi('持仓品种', n2(rows.length, 0), f.inst || f.kw ? '筛选前 ' + allN + ' 个' : '多头 ' + longN + ' / 空头 ' + shortN) +
      kpi('总敞口（绝对值合计）', n2(grossExp, 1) + '%', 'exposure % 绝对值之和，非净敞口') +
      kpi('最新移仓中', n2(arr(ix.latestRoll && ix.latestRoll.rec.roll && ix.latestRoll.rec.roll.active).length, 0), ix.latestRoll ? 'Roll 报告 ' + esc(dOnly(ix.latestRoll.date)) : '') +
      '</div>';
    h += '<div class="note section">持仓为最新风险报告（提交 <span class="mono">' + esc(c.short) + '</span>，报告生成于 ' + esc(rk.produced || '—') + '）的快照，字段依次为：持仓手数 position、价格 price、敞口占资金 % exposure、风险占资金 % risk、合约敞口（本币）contract_exposure、单合约年风险 annual_risk_per_contract、年化波动 % annual_perc_stdev、基础点值 point_size_base。价格与仓位是报告时点值，非实时行情。</div>';

    // 风险历史
    const riskPts = ix.risk.filter((r) => isNum(r.tr)).map((r) => [Date.parse(r.d), r.tr]);
    const margPts = ix.risk.filter((r) => isNum(r.margin)).map((r) => [Date.parse(r.d), r.margin]);
    const capPts = ix.risk.filter((r) => isNum(r.cap)).map((r) => [Date.parse(r.d), r.cap]);
    h += '<div class="grid k2 section">' +
      '<div class="card"><h3 style="margin:0 0 6px;font-size:13.5px">风险与保证金历史（% 资金）</h3>' + lineChart({ series: [{ name: '总风险 %', pts: riskPts, color: 'var(--s3)' }, { name: '保证金占用 %', pts: margPts, color: 'var(--s4)' }], fmt: (v) => n2(v, 0) + '%' }) + '</div>' +
      '<div class="card"><h3 style="margin:0 0 6px;font-size:13.5px">账户资金历史（USD）</h3>' + lineChart({ series: [{ name: '账户资金', pts: capPts, color: 'var(--s2)' }], zero: false, fmt: compactUsd }) + '</div>' +
      '</div>';

    // 资产类别 + beta
    const assets = Array.from(new Set(Object.keys(byAsset).concat(Object.keys(betaA), Object.keys(betaP)))).sort();
    const assetRows = assets.map((a) => '<tr><td>' + esc(a) + '</td><td class="num">' + (isNum(byAsset[a]) ? n2(byAsset[a], 1) + '%' : '—') + '</td><td class="num">' + (isNum(betaA[a]) ? n2(betaA[a], 2) : '—') + '</td><td class="num">' + (isNum(betaP[a]) ? n2(betaP[a], 2) : '—') + '</td></tr>').join('');
    const stratRows = Object.entries(obj(rk.by_strategy)).map((kv) => '<tr><td>' + esc(kv[0]) + '</td><td class="num">' + n2(kv[1], 2) + '%</td></tr>').join('') || '<tr><td colspan="2" class="muted">—</td></tr>';
    h += '<div class="grid k2 section">' +
      '<div class="card"><h3 style="margin:0 0 8px;font-size:13.5px">资产类别风险与 Beta</h3>' + tbl(['资产类别', { t: '风险占比 %', n: true }, { t: 'beta_asset', n: true }, { t: 'beta_portfolio', n: true }], assetRows) + '<div class="note" style="margin-top:6px">by_asset 为各资产类别风险占资金比例（合计≈总风险）；beta_asset / beta_portfolio 为报告给出的组合对各资产的 beta 暴露。</div></div>' +
      '<div class="card"><h3 style="margin:0 0 8px;font-size:13.5px">策略风险</h3>' + tbl(['策略', { t: '风险 %', n: true }], stratRows) + '<div class="note" style="margin-top:6px">当前报告仅含单一策略 dynamic_TF_carry，残差收益不计入风险报告。</div></div>' +
      '</div>';

    // 持仓表
    h += '<div class="section"><h3>最新持仓快照 <span class="hint">' + esc(filterNote(allN, rows.length)) + ' · 按 |风险%| 降序</span></h3>';
    if (!rows.length) h += '<div class="empty">没有符合筛选条件的持仓</div>';
    else {
      const trs = rows.map((x) => '<tr>' +
        '<td><b>' + esc(x.code) + '</b>' + (x.meta.a ? ' <span class="chip">' + esc(x.meta.a) + '</span>' : '') + '<div class="muted small">' + esc(x.meta.n || '') + '</div></td>' +
        '<td class="num ' + (Number(x.pos) > 0 ? 'up' : (Number(x.pos) < 0 ? 'down' : '')) + '">' + (isNum(x.pos) ? signed(x.pos, 0) : '—') + '</td>' +
        '<td class="num mono">' + (isNum(x.price) ? n2(x.price, x.price < 10 ? 4 : 2) : '—') + '</td>' +
        '<td class="num">' + (isNum(x.exp) ? n2(x.exp, 1) + '%' : '—') + '</td>' +
        '<td class="num">' + (isNum(x.risk) ? n2(x.risk, 1) + '%' : '—') + '</td>' +
        '<td class="num">' + (isNum(x.cexp) ? n2(x.cexp, 0) : '—') + '</td>' +
        '<td class="num">' + (isNum(x.arpc) ? n2(x.arpc, 0) : '—') + '</td>' +
        '<td class="num">' + (isNum(x.apct) ? n2(x.apct, 1) + '%' : '—') + '</td>' +
        '<td class="num">' + (isNum(x.psb) ? n2(x.psb, 1) : '—') + '</td>' +
        '</tr>').join('');
      h += tbl(['品种 / 资产类别 / 说明', { t: '持仓', n: true }, { t: '价格', n: true }, { t: '敞口 %', n: true }, { t: '风险 %', n: true }, { t: '合约敞口', n: true }, { t: '单合约年风险', n: true }, { t: '年化波动 %', n: true }, { t: '点值', n: true }], trs);
    }
    h += '</div>';

    // 移仓状态
    const rollC = ix.latestRoll;
    if (rollC && rollC.rec.roll) {
      const rl = rollC.rec.roll, act = arr(rl.active);
      h += '<div class="section"><h3>移仓状态（Roll 报告） <span class="hint">提交 ' + esc(rollC.short) + ' · ' + esc(dOnly(rollC.date)) + ' · 共 ' + (rl.n_rows || 0) + ' 行，其中非 No_Open/No_Roll ' + act.length + ' 个</span></h3>';
      h += '<div class="section">' + Object.entries(obj(rl.status_counts)).map((kv) => '<span class="chip">' + esc(kv[0]) + ' <b>' + kv[1] + '</b></span>').join('') + '</div>';
      if (act.length) {
        h += tbl(['品种', '状态', { t: 'roll_expiry', n: true }, { t: 'price_expiry', n: true }, { t: 'carry_expiry', n: true }, { t: 'position_priced', n: true }, 'contract_priced', 'contract_fwd'],
          act.map((x) => '<tr><td>' + esc(x[0]) + '</td><td><span class="chip info">' + esc(x[1]) + '</span></td><td class="num">' + esc(x[2]) + '</td><td class="num">' + esc(x[3]) + '</td><td class="num">' + esc(x[4]) + '</td><td class="num">' + esc(x[5]) + '</td><td class="mono">' + esc(x[6]) + '</td><td class="mono">' + esc(x[7]) + '</td></tr>').join(''));
        h += '<div class="note" style="margin-top:6px">仅列出状态既非 No_Open 也非 No_Roll 的品种（正在展期或临近展期）。列含义：距 roll / price / carry 到期天数、position 是否已定价、当前/远期合约代码。完整 222 行见报告中心 Roll 报告原文。</div>';
      } else h += '<div class="note">当前没有处于移仓状态的品种。</div>';
      h += '</div>';
    }
    return h;
  }

  // ============================================================ 收益曲线
  function viewPnl() {
    const ix = S.idx, f = S.filters;
    const pts = ix.pnl.filter((p) => inRange(p.d));
    const rangeLabel = (f.from || (pts[0] ? pts[0].d : '起始')) + ' ~ ' + (f.to || (pts.length ? pts[pts.length - 1].d : '最新'));
    if (!pts.length) return '<div class="empty">所选时间范围内没有损益报告</div>';

    let eq = 1; const cum = [], daily = [];
    for (const p of pts) { eq *= (1 + p.total / 100); cum.push([Date.parse(p.d), (eq - 1) * 100]); daily.push([p.d, p.total]); }
    const cumPct = (eq - 1) * 100;
    const vals = pts.map((p) => p.total);
    const mean = sum(vals) / vals.length;
    const sd = Math.sqrt(sum(vals, (v) => (v - mean) * (v - mean)) / Math.max(1, vals.length - 1));
    const sharpe = sd > 0 ? mean / sd * Math.sqrt(252) : null;
    let peak = 1, mdd = 0, e2 = 1;
    for (const p of pts) { e2 *= (1 + p.total / 100); if (e2 > peak) peak = e2; const dd = (e2 / peak - 1) * 100; if (dd < mdd) mdd = dd; }
    const best = pts.reduce((a, b) => b.total > a.total ? b : a, pts[0]);
    const worst = pts.reduce((a, b) => b.total < a.total ? b : a, pts[0]);
    const winRate = pts.filter((p) => p.total > 0).length / pts.length * 100;

    let h = '';
    h += '<div class="grid k6 section">' +
      kpi('区间累计收益', '<span class="' + dirCls(cumPct) + '">' + pc(cumPct, 2) + '</span>', esc(rangeLabel) + ' · ' + pts.length + ' 个交易日') +
      kpi('日均损益', pc(mean, 3), '标准差 ' + n2(sd, 3) + '%') +
      kpi('年化 Sharpe（近似）', sharpe === null ? '—' : n2(sharpe, 2), 'mean/std×√252，未扣无风险利率') +
      kpi('最大回撤', '<span class="down">' + pc(mdd, 2) + '</span>', '基于区间内复利净值') +
      kpi('最佳 / 最差单日', '<span class="up">' + pc(best.total, 2) + '</span> / <span class="down">' + pc(worst.total, 2) + '</span>', esc(best.d) + ' / ' + esc(worst.d)) +
      kpi('上涨日占比', n2(winRate, 1) + '%', pts.filter((p) => p.total > 0).length + ' / ' + pts.length + ' 天') +
      '</div>';
    h += '<div class="note section">损益来自 <span class="mono">P&amp;L_report</span> 的 <span class="mono">Total p&amp;l</span>（占账户资金百分比，1 = 1%，通常覆盖前一日约 22:48 至当日约 22:48）。累计曲线按日度复利计算；账户资金规模见「持仓与风险」页（仅 Risk_report 提供 capital 绝对额）。曲线按上方时间范围筛选；品种与关键词筛选仅作用于交易/时间线/持仓/质量页，不改变组合收益曲线。另：账户资金（capital）会因外部出入金出现跳升（见账户资金曲线），不等同于交易盈亏；累计收益仅由 P&amp;L_report 的日度百分比复利得到。</div>';

    h += '<div class="grid k2 section">' +
      '<div class="card"><h3 style="margin:0 0 6px;font-size:13.5px">区间累计收益（%）</h3>' + lineChart({ series: [{ name: '累计收益 %', pts: cum, color: 'var(--s1)' }], area: true, zero: false, fmt: (v) => n2(v, 0) + '%' }) + '</div>' +
      '<div class="card"><h3 style="margin:0 0 6px;font-size:13.5px">每日总损益（%）</h3>' + barChart(daily, { h: 200 }) + '</div>' +
      '</div>';

    // 区间归因
    const assetSum = {}, instrSum = {}, stratSum = {}, residSum = { v: 0 }, futSum = { v: 0 };
    let nAsset = 0, nInstr = 0, nStrat = 0;
    for (const p of pts) {
      const rec = p.c.rec && p.c.rec.pnl; if (!rec) continue;
      const ba = obj(rec.by_asset), bi = obj(rec.by_instrument), bs = obj(rec.by_strategy);
      if (Object.keys(ba).length) { nAsset++; for (const k in ba) assetSum[k] = (assetSum[k] || 0) + Number(ba[k] || 0); }
      if (Object.keys(bi).length) { nInstr++; for (const k in bi) instrSum[k] = (instrSum[k] || 0) + Number(bi[k] || 0); }
      if (Object.keys(bs).length) { nStrat++; for (const k in bs) stratSum[k] = (stratSum[k] || 0) + Number(bs[k] || 0); }
      if (isNum(rec.futures)) futSum.v += rec.futures;
      if (isNum(rec.residual)) residSum.v += rec.residual;
    }
    const kvRows = (o, label, signedPct) => tbl([label, { t: '区间合计 %', n: true }], Object.entries(o).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map((kv) => '<tr><td>' + esc(kv[0]) + '</td><td class="num ' + dirCls(kv[1]) + '">' + (signedPct ? pc(kv[1], 2) : n2(kv[1], 2)) + '</td></tr>').join('') || '<tr><td colspan="2" class="muted">—</td></tr>');
    h += '<div class="section"><h3>区间归因汇总 <span class="hint">对区间内每份 P&amp;L 报告的分项直接求和（单位：% 资金；非复利，因项保留 1~3 位小数存在舍入）</span></h3>' +
      '<div class="grid k4">' +
      '<details class="acc" open><summary>按资产类别 <span class="muted">' + Object.keys(assetSum).length + ' 类 · ' + nAsset + ' 天</span></summary>' + kvRows(assetSum, '资产类别', true) + '</details>' +
      '<details class="acc" open><summary>按策略 <span class="muted">' + nStrat + ' 天</span></summary>' + kvRows(stratSum, '策略', true) +
      '<div class="note" style="margin-top:6px">期货合计 ' + pc(futSum.v, 2) + ' · 残差合计 ' + pc(residSum.v, 2) + '</div></details>' +
      '<details class="acc"><summary>品种贡献 Top 15（按绝对值） <span class="muted">' + Object.keys(instrSum).length + ' 个品种 · ' + nInstr + ' 天</span></summary>' +
      kvRows(Object.fromEntries(Object.entries(instrSum).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 15)), '品种', true) + '</details>' +
      '<details class="acc"><summary>品种拖累（最负）Top 10</summary>' +
      kvRows(Object.fromEntries(Object.entries(instrSum).sort((a, b) => a[1] - b[1]).slice(0, 10)), '品种', true) + '</details>' +
      '</div></div>';

    // 最新一天明细
    const last = pts[pts.length - 1], lp = last.c.rec && last.c.rec.pnl;
    if (lp) {
      const bi = Object.entries(obj(lp.by_instrument)).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
      const bs = Object.entries(obj(lp.by_strategy)), ba = Object.entries(obj(lp.by_asset));
      const mini = (items, label) => tbl([label, { t: '损益 %', n: true }], items.map((kv) => '<tr><td>' + esc(kv[0]) + '</td><td class="num ' + dirCls(kv[1]) + '">' + pc(kv[1], 3) + '</td></tr>').join('') || '<tr><td colspan="2" class="muted">—</td></tr>');
      h += '<div class="section"><h3>最新一份损益明细 <span class="hint">' + esc(last.d) + ' · 报告生成 ' + esc(lp.produced || '—') + ' · 窗口 ' + esc(lp.w_from || '?') + ' → ' + esc(lp.w_to || '?') + '　<button class="btn sm" data-act="commit" data-sha="' + esc(last.c.sha) + '">查看来源提交</button></span></h3>' +
        '<div class="grid k3"><div class="card"><div class="muted small">总损益</div><div style="font-size:22px;font-weight:680" class="' + dirCls(lp.total) + '">' + pc(lp.total, 3) + '</div><div class="small muted">期货 ' + pc(lp.futures, 3) + ' · 残差 ' + pc(lp.residual, 3) + '</div></div>' +
        mini(bs, '策略') + mini(ba, '资产类别') + '</div>' +
        '<div class="section" style="margin-top:10px"><div class="muted small" style="margin-bottom:4px">分品种（仅列出报告中的非零项，按绝对影响排序）</div>' + mini(bi, '品种') + '</div></div>';
    }
    return h;
  }

  // ============================================================ 报告中心
  function renderDigest(id, dig) {
    if (!dig || dig.ok === false) return '<div class="note">该报告暂无可用摘要（' + esc(dig && dig.err || '未解析') + '）</div>';
    const dot = (v) => esc(v === null || v === undefined ? '—' : v);
    if (id === 'costs') return tbl(['品种', { t: 'SR 成本', n: true }, { t: '成本占比 %', n: true }, { t: '年化波动 %', n: true }], arr(dig.top).map((r) => '<tr><td>' + dot(r[0]) + '</td><td class="num">' + n2(r[1], 4) + '</td><td class="num">' + n2(r[2], 3) + '</td><td class="num">' + n2(r[3], 2) + '</td></tr>').join('')) + '<div class="note" style="margin-top:6px">摘自 Costs_report（共 ' + (dig.n_rows || 0) + ' 个品种，此处为 SR 成本最高的 15 个）。</div>';
    if (id === 'slippage') {
      const t = (k, label) => tbl(['品种', { t: label + ' 估计', n: true }, { t: '设定值', n: true }, { t: '差异 %', n: true }], arr(dig[k]).map((r) => '<tr><td>' + dot(r[0]) + '</td><td class="num">' + n2(r[1], 3) + '</td><td class="num">' + n2(r[2], 3) + '</td><td class="num">' + n2(r[3], 1) + '</td></tr>').join(''));
      return '<div class="muted small" style="margin-bottom:4px">Slippage (ticks per lot) — 估计滑点显著高于设定的品种</div>' + t('ticks', 'ticks') + '<div class="muted small" style="margin:12px 0 4px">Slippage (normalised by annual vol, BP of annual SR)</div>' + t('price', '价格') + '<div class="note" style="margin-top:6px">摘自 Slippage_report（共 ' + (dig.n_rows || 0) + ' 个品种）。</div>';
    }
    if (id === 'liquidity') return tbl(['品种', { t: '日均合约数', n: true }, { t: '日均风险（百万美元）', n: true }], arr(dig.top).map((r) => '<tr><td>' + dot(r[0]) + '</td><td class="num">' + n2(r[1], 0) + '</td><td class="num">' + n2(r[2], 1) + '</td></tr>').join('')) + '<div class="note" style="margin-top:6px">Liquidity_report 共 ' + (dig.n_rows || 0) + ' 个品种，按日均风险（美元）降序前 15。</div>';
    if (id === 'instrument_risk') return tbl(['品种', { t: '年化波动 %', n: true }, { t: '单合约年风险', n: true }, { t: '价格', n: true }], arr(dig.top).map((r) => '<tr><td>' + dot(r[0]) + '</td><td class="num">' + n2(r[1], 1) + '</td><td class="num">' + n2(r[2], 0) + '</td><td class="num">' + n2(r[3], 2) + '</td></tr>').join('')) + '<div class="note" style="margin-top:6px">Instrument_risk_report（' + (dig.n_rows || 0) + ' 个品种），按单合约年风险降序前 12。</div>';
    if (id === 'min_capital') return tbl(['品种', { t: '最小资金（美元）', n: true }, { t: '单合约最小资金', n: true }], arr(dig.top).map((r) => '<tr><td>' + dot(r[0]) + '</td><td class="num">' + n2(r[1], 0) + '</td><td class="num">' + n2(r[2], 0) + '</td></tr>').join('')) + '<div class="note" style="margin-top:6px">Minimum_capital_report（' + (dig.n_rows || 0) + ' 个品种），按最小资金降序前 15。</div>';
    if (id === 'market_monitor') {
      const movers = obj(dig.movers);
      let s = '<div class="note" style="margin-bottom:8px">Market_monitor_report：对 ' + (dig.n_instruments || 0) + ' 个品种按周期统计涨跌幅（change）与波动调整后涨跌（vol_adjusted），每周期给出涨幅前 5 / 跌幅前 5。表内 name 为报告输出列，部分版本为品种代号。</div>';
      for (const p of Object.keys(movers)) {
        const rows = arr(movers[p]);
        s += '<div class="muted small" style="margin:8px 0 3px">周期 ' + esc(p) + '（前 5 行为涨幅居前，后 5 行为跌幅居前）</div>' +
          tbl(['name', { t: 'change %', n: true }, { t: 'vol_adjusted', n: true }], rows.map((r) => '<tr><td>' + dot(r[0]) + '</td><td class="num ' + dirCls(r[1]) + '">' + (isNum(r[1]) ? signed(r[1], 2) + '%' : '—') + '</td><td class="num">' + (isNum(r[2]) ? n2(r[2], 2) : '—') + '</td></tr>').join(''));
      }
      return s;
    }
    if (id === 'instrument_list') return '<div class="note">Instrument_list 是最初的品种配置清单（581 个品种，最后更新于 2023-03-23，之后不再提交，但品种元数据仍沿用至品种档案）。完整明细见下方原文与「持仓与风险」页的品种说明。</div>';
    return '<pre class="raw">' + esc(JSON.stringify(dig, null, 1)) + '</pre>';
  }

  function reportVersionTable(rep) {
    const list = S.idx.repVersions[rep.id] || [];
    const lim = S.limits.repver || LIMIT_DEFAULT.repver;
    const shown = list.slice(0, lim);
    if (!list.length) return '<div class="note">仓库历史中没有该文件的提交记录（仅作为占位登记）。</div>';
    const rows = shown.map((v) => '<tr>' +
      '<td class="mono">' + esc(dOnly(v.date)) + '</td>' +
      '<td class="mono">' + esc(v.short) + '</td>' +
      '<td class="mono small">' + esc(String(v.blob || '').slice(0, 10)) + '</td>' +
      '<td class="num">' + fmtBytes(v.size) + '</td>' +
      '<td class="mono">' + esc(v.st || 'M') + '</td>' +
      '<td>' + (v.st !== 'D' ? rawLink(v.path, v.blob, v.sha, S.served ? '原始' : 'GitHub') : '<span class="muted">已删除</span>') + ' · ' + ghBlobLink(v.path, v.sha, 'GitHub') + ' · <a href="' + GITHUB + '/commit/' + v.sha + '" target="_blank" rel="noopener">提交</a></td>' +
      '</tr>').join('');
    return '<div class="toolbar"><span class="muted small">共 ' + list.length + ' 次更新，以下为最近 ' + shown.length + ' 次（新→旧）</span></div>' +
      tbl(['提交日期', '提交', 'blob', { t: '大小', n: true }, '状态', '溯源'], rows) + moreBtn('repver', shown.length, list.length);
  }

  function viewReports() {
    const D = S.data;
    const order = ['core', 'aux', 'extra', 'uncertain'];
    let list = '';
    for (const lv of order) {
      const reps = D.reports.filter((r) => r.level === lv);
      if (!reps.length) continue;
      list += '<div class="grp">' + esc(LEVEL_LABEL[lv]) + ' · ' + reps.length + '</div>';
      for (const r of reps) {
        const st = r.id === 'tempfile' ? (r.present || 0) + ' 现存' : (r.updates || 0) + ' 次';
        list += '<div class="rep-item' + (S.repSel === r.id ? ' on' : '') + '" data-act="rep" data-id="' + esc(r.id) + '">' +
          '<div><div class="nm">' + esc(r.title) + '</div><div class="fn mono">' + esc(r.file) + '</div></div>' +
          '<div class="st">' + esc(st) + '<br>' + esc(r.last || '—') + '</div></div>';
      }
    }
    const rep = D.reports.find((r) => r.id === S.repSel) || D.reports[0];
    let h = '';
    if (S.filters.from || S.filters.to || S.filters.inst) h += '<div class="banner" style="margin-bottom:10px">报告中心只展示 HEAD 最新版本与全部历史版本；上方日期 / 品种筛选不影响本页，关键词用于正文与 PDF 文本高亮。</div>';
    h += '<div class="rep-layout"><div class="rep-list">' + list + '</div><div>';
    h += '<div class="card rep-head"><div class="crumb">报告中心 / ' + esc(LEVEL_LABEL[rep.level] || rep.level) + ' / <span class="mono">' + esc(rep.file) + '</span></div>' +
      '<h2>' + esc(rep.title) + ' <span class="small muted" style="font-weight:400">' + esc(rep.en || '') + '</span></h2>' +
      '<div class="tagline"><span class="chip acc">' + esc(rep.fmt || '') + '</span>' + (rep.parser ? '<span class="chip">解析器 ' + esc(rep.parser) + '</span>' : '<span class="chip">仅登记</span>') +
      (rep.core ? '<span class="chip info">核心日报</span>' : '') + '<span class="chip">' + (rep.versions || 0) + ' 个去重版本</span><span class="chip">' + (rep.updates || 0) + ' 次更新</span>' +
      '<span class="chip">' + esc(rep.first || '—') + ' → ' + esc(rep.last || '—') + '</span></div>' +
      '<div class="rep-desc">' + esc(rep.desc || '') + '</div>' +
      (rep.notes ? '<div class="note">注：' + esc(rep.notes) + '</div>' : '') +
      '<div class="toolbar" style="margin-top:10px;margin-bottom:0">' +
      (rep.last_blob ? rawLink(rep.last_path || rep.file, rep.last_blob, rep.last_sha || D.meta.head, S.served ? '打开最新原始文件' : '在 GitHub 打开最新版本') : '') +
      (rep.last_blob ? ' · ' + ghBlobLink(rep.last_path || rep.file, rep.last_sha || D.meta.head, 'GitHub blob 链接') : '') +
      ' · <span class="muted small">最新 blob <span class="mono">' + esc(String(rep.last_blob || '—')) + '</span> · ' + fmtBytes(rep.last_size) + '</span></div>' +
      '</div>';

    if (arr(rep.fields).length) {
      h += '<div class="section" style="margin-top:12px"><h3>字段说明</h3>' + tbl(['字段 / 解析键', '含义'], rep.fields.map((f) => '<tr><td class="mono wrap">' + esc(f[0]) + '</td><td class="wrap">' + esc(f[1]) + '</td></tr>').join('')) + '</div>';
    }

    // 摘要
    const dig = rep.digest || (D.docs.digests || {})[rep.id];
    if (dig && rep.id !== 'tempfile') {
      h += '<div class="section"><h3>最新摘要 <span class="hint">由解析器从 HEAD 版本提取' + (dig.produced ? ' · 报告生成于 ' + esc(dig.produced) : '') + '</span></h3><div class="card">' + renderDigest(rep.id, dig) +
        (dig.blob ? '<div class="note" style="margin-top:8px">来源 blob <span class="mono">' + esc(dig.blob) + '</span> · ' + fmtBytes(dig.size) + '</div>' : '') + '</div></div>';
    }

    // 最新正文
    const txt = (D.docs.texts || {})[rep.id], pdf = (D.docs.pdf || {})[rep.id];
    if (txt) {
      h += '<div class="section"><h3>最新正文 <span class="hint">HEAD 版本 ' + esc(String(rep.last_blob || '').slice(0, 10)) + ' · ' + txt.length.toLocaleString() + ' 字符' + (S.filters.kw ? ' · 关键词“' + esc(S.filters.kw) + '”已高亮' : '') + '</span></h3>' +
        '<pre class="raw">' + hl(txt, S.filters.kw) + '</pre></div>';
    }
    if (pdf) {
      const pages = arr(pdf.pages);
      h += '<div class="section"><h3>最新 PDF 逐页文本 <span class="hint">共 ' + (pdf.n || pages.length) + ' 页 · 由 pymupdf 提取的文本层（图表信息不可见）</span></h3>' +
        '<div class="note" style="margin-bottom:8px">PDF 原文件：' + (pdf.blob ? rawLink(rep.last_path || rep.file, pdf.blob, (D.docs && D.docs.head) || D.meta.head, S.served ? '本地 PDF' : 'GitHub PDF') + ' · ' + ghBlobLink(rep.last_path || rep.file, (D.docs && D.docs.head) || D.meta.head, 'GitHub blob') : '—') + '</div>';
      pages.forEach((pg, i) => {
        h += '<details class="acc"' + (i < 2 ? ' open' : '') + '><summary>第 ' + (i + 1) + ' 页 <span class="muted">' + esc(String(pg || '').slice(0, 70)) + '…</span></summary><pre class="raw" style="max-height:320px">' + hl(pg, S.filters.kw) + '</pre></details>';
      });
      h += '</div>';
    }
    if (!txt && !pdf && rep.id !== 'tempfile' && !dig) {
      h += '<div class="section"><div class="banner">该文件在 HEAD 中不存在或未内嵌正文（可能为已废弃的占位/历史文件）。可在下方历史版本中逐次溯源，或到 GitHub 查看。</div></div>';
    }

    if (rep.id === 'tempfile') {
      h += '<div class="section"><h3>临时 PDF 产物 <span class="hint">共 ' + (D.tmp_files || []).length + ' 个历史文件 · HEAD 现存 ' + (rep.present || 0) + ' 个</span></h3>' +
        '<div class="banner warn">这些 <span class="mono">_tempfile_*.pdf</span> 文件来自报告生成流程的中间输出，文件名含时间戳。仓库没有说明其确切用途，因此标记为“来源不确定”（uncertain_provenance），<b>不计入正式报告序列</b>；本页仅对其首页文本做摘要（kind 为按内容推断）。完整列表见「数据质量」页。</div>' +
        '<div class="toolbar" style="margin-top:10px"><button class="btn" data-act="tab" data-tab="quality">前往数据质量页查看全部临时文件</button></div></div>';
    } else {
      h += '<div class="section"><h3>版本历史与溯源 <span class="hint">每次更新对应的提交、blob 与大小；点“原始”可回读当时文件（需本地服务）</span></h3>' + reportVersionTable(rep) + '</div>';
    }
    h += '</div></div>';
    return h;
  }

  // ============================================================ 数据质量
  function viewQuality() {
    const D = S.data, m = D.meta, defs = D.flag_defs || {}, counts = m.quality_counts || {};
    const allQ = D.quality || [];
    const f = S.filters;
    let qlist = allQ.filter((q) => {
      if (!inRange(q.d)) return false;
      if (f.kw) { const k = f.kw.toLowerCase(); const hay = [q.c, q.p, q.sha, q.m, (defs[q.c] || {}).label || ''].join(' ').toLowerCase(); if (hay.indexOf(k) < 0) return false; }
      return true;
    });
    const lim = S.limits.quality || LIMIT_DEFAULT.quality;
    const shown = qlist.slice(0, lim);

    let h = '';
    h += '<div class="grid k4 section">' +
      kpi('警告项', n2(m.counts ? m.counts.quality_warn : 0, 0), '需关注的解析/缺失问题', m.counts && m.counts.quality_warn ? 'up' : '') +
      kpi('提示项', n2(m.counts ? m.counts.quality_info : 0, 0), '格式演进、来源不确定等说明性标记') +
      kpi('质量项合计', n2(allQ.length, 0), '可按时间 / 关键词筛选') +
      kpi('标记类型', n2(Object.keys(defs).length, 0), Object.keys(counts).length + ' 类在历史中出现') +
      '</div>';

    // 词典表
    const defRows = Object.keys(defs).map((code) => ({ code, ...defs[code], n: counts[code] || 0 })).sort((a, b) => (b.n - a.n) || a.code.localeCompare(b.code));
    h += '<div class="section"><h3>标记词典与出现次数 <span class="hint">severity=none 的标记仅记录在提交 q 字段中、不计入质量清单（如正常状态提示）</span></h3>' +
      tbl(['代码', '含义', '级别', { t: '出现次数', n: true }, '说明'], defRows.map((d) => '<tr><td class="mono">' + esc(d.code) + '</td><td>' + esc(d.label) + '</td><td><span class="chip ' + (d.sev === 'warn' ? 'warn' : (d.sev === 'info' ? 'info' : '')) + '">' + esc(SEV_LABEL[d.sev] || d.sev) + '</span></td><td class="num">' + (d.n || '—') + '</td><td class="wrap small">' + esc(d.desc) + '</td></tr>').join('')) + '</div>';

    // 缺失报告聚合
    const miss = {};
    let missN = 0;
    for (const q of allQ) if (q.c === 'missing_report' && (!f.from || q.d >= f.from) && (!f.to || q.d <= f.to)) { missN++; for (const r of String(q.m || '').split(',')) if (r) miss[r] = (miss[r] || 0) + 1; }
    const missRows = Object.entries(miss).sort((a, b) => b[1] - a[1]).map((kv) => { const r = D.reports.find((x) => x.id === kv[0]); return '<tr><td>' + esc(r ? r.title : kv[0]) + ' <span class="mono muted small">' + esc(kv[0]) + '</span></td><td class="num">' + kv[1] + '</td></tr>'; }).join('');
    h += '<div class="section"><h3>缺失报告推断 <span class="hint">期望模型：某核心日报在更早的 30 个提交中更新率 ≥80%，而本次提交未包含它 → 记 missing_report（不用未来信息）</span></h3>' +
      (missN ? tbl(['未更新的核心报告', { t: '次数', n: true }], missRows) + '<div class="note" style="margin-top:6px">当前时间筛选下共 ' + missN + ' 次缺失事件。缺失可能是节假日/非交易日、报告生成失败或该次提交只包含部分文件；提交的原始文件列表与 hl 指标仍完整保留，可点开对应提交核对。</div>'
        : '<div class="note">当前筛选范围内没有缺失报告标记。</div>') + '</div>';

    // 质量项
    h += '<div class="section"><h3>质量事件明细 <span class="hint">' + esc(filterNote(allQ.length, qlist.length)) + ' · ' + esc(filterKpiNote()) + '</span></h3>';
    if (!qlist.length) h += '<div class="empty">没有符合条件的质量事件</div>';
    else {
      h += tbl(['日期', '提交', '报告', '标记', '细节 / 证据'], shown.map((q) => {
        const def = defs[q.c] || {};
        const rep = D.reports.find((r) => r.id === q.p);
        return '<tr><td class="mono">' + esc(q.d) + '</td><td class="mono">' + esc(q.sha) + '</td><td class="small">' + esc(rep ? rep.title : (q.p || '—')) + '</td>' +
          '<td><span class="chip ' + (q.sev === 'warn' ? 'warn' : 'info') + '" title="' + esc(def.desc || '') + '">' + esc(def.label || q.c) + ' <span class="mono" style="opacity:.6">' + esc(q.c) + '</span></span></td>' +
          '<td class="wrap small">' + esc(q.m || '') + '</td></tr>';
      }).join('')) + moreBtn('quality', shown.length, qlist.length);
    }
    h += '</div>';

    // 临时文件
    const tmpAll = D.tmp_files || [];
    const tmpList = tmpAll.filter((t) => { if (!inRange(t.d)) return false; if (f.kw) { const k = f.kw.toLowerCase(); if ([t.path, t.kind, t.sn, t.ts].join(' ').toLowerCase().indexOf(k) < 0) return false; } return true; });
    const tlim = S.limits.tmp || LIMIT_DEFAULT.tmp, tshown = tmpList.slice(0, tlim);
    const kindCount = {}; tmpAll.forEach((t) => kindCount[t.kind] = (kindCount[t.kind] || 0) + 1);
    h += '<div class="section"><h3>来源不确定的临时 PDF <span class="hint">_tempfile_*.pdf 历史共 ' + tmpAll.length + ' 个，HEAD 现存 ' + tmpAll.filter((t) => t.present).length + ' 个 · 仅作记录，不计入正式报告</span></h3>' +
      '<div class="section">' + Object.entries(kindCount).sort((a, b) => b[1] - a[1]).map((kv) => '<span class="chip">' + esc(kv[0]) + ' <b>' + kv[1] + '</b></span>').join('') + '</div>' +
      '<div class="toolbar"><span class="muted small">' + esc(filterNote(tmpAll.length, tmpList.length)) + '</span></div>';
    if (tshown.length) {
      h += tbl(['文件名', '提交日期', '推断类型', { t: '页数', n: true }, { t: '大小', n: true }, 'HEAD 现存', '首页片段（推断摘要）'], tshown.map((t) =>
        '<tr><td class="mono small">' + esc(t.path) + '</td><td class="mono">' + esc(t.d) + '</td><td><span class="chip">' + esc(t.kind) + '</span></td><td class="num">' + esc(t.pages === null || t.pages === undefined ? '—' : t.pages) + '</td><td class="num">' + fmtBytes(t.size) + '</td><td>' + (t.present ? '<span class="chip ok">是</span>' : '<span class="chip">否</span>') + '</td><td class="wrap small">' + esc(t.sn || '') + '</td></tr>').join('')) +
        moreBtn('tmp', tshown.length, tmpList.length);
    } else h += '<div class="empty">没有符合条件的临时文件</div>';
    h += '</div>';

    // 已知约定
    h += '<div class="section"><h3>已知缺失、不确定性与口径约定</h3><div class="card"><ul class="note" style="margin:0;padding-left:18px">' +
      '<li><b>收益口径</b>：P&amp;L_report 只给账户资金百分比（1 = 1%），不给绝对金额；绝对资金额仅来自 Risk_report 的 <span class="mono">capital</span> 列，两者日期时点可能差一天。</li>' +
      '<li><b>持仓为快照</b>：Risk_report 只包含报告时点持仓，无法还原两次报告之间的盘中仓位变化；成交明细来自 Trade_report 的订单表，不保证与持仓变动逐笔完全对平（对账差异见 Reconcile_report）。</li>' +
      '<li><b>重复订单</b>：同一 <span class="mono">oid</span> 可能出现在相邻多份 Trade_report（' + (S.idx.rawTradeRows - S.idx.trades.length) + ' 条重复行），前端按 oid 去重并保留最新一份，界面以 ×N 标注。</li>' +
      '<li><b>报告时间格式</b>：抬头时间通常为 DD/MM/YYYY HH:MM；2022-03-22 一份为美式 MM/DD/YYYY，已标注 date_us_format。极旧版本缺少 margin_pct 或 Slippage 小节（标注 missing_component）。</li>' +
      '<li><b>缺失报告</b>：缺失推断基于历史更新频率的启发式，不等同于“报告被删除”；实际以提交文件列表为准。</li>' +
      '<li><b>临时 PDF</b>：<span class="mono">_tempfile_*</span> 来源与用途无文档说明，已标注 uncertain_provenance 并排除在正式报告序列之外。</li>' +
      '<li><b>解析容差</b>：分项合计与总额不符超过舍入容差时记 sum_mismatch；解析异常记 parse_error 并保留原始文件可对照。</li>' +
      '<li><b>PDF 文本层</b>：账户曲线、交易规则 P&amp;L、动态优化图仅提取 PDF 文本层与标题信息，图中曲线数值未做像素级还原；已在报告中心提供逐页文本与原始 PDF 链接。</li>' +
      '</ul></div></div>';
    return h;
  }

  // ============================================================ 说明与溯源
  function viewAbout() {
    const D = S.data, m = D.meta, c = m.counts || {};
    let h = '';
    h += '<div class="grid k2 section">' +
      '<div class="card"><h3 style="margin:0 0 8px;font-size:14px">数据来源</h3><dl class="kv">' +
      '<dt>被监控仓库</dt><dd><a href="' + esc(m.repo ? m.repo.url : GITHUB) + '" target="_blank" rel="noopener">' + esc(m.repo ? m.repo.owner + '/' + m.repo.name : 'robcarver17/reports') + '</a>（分支 ' + esc(m.repo ? m.repo.branch : 'master') + '）</dd>' +
      '<dt>仓库说明</dt><dd>' + esc(m.repo ? m.repo.desc : '') + '</dd>' +
      '<dt>作者</dt><dd>Rob Carver（<span class="mono">robcarver17</span>，pysystemtrade 作者）。仓库由自动任务每日约 23:30 UTC 提交一次 <span class="mono">auto commit reports</span>。</dd>' +
      '<dt>覆盖范围</dt><dd>' + esc(dOnly(m.first_date)) + ' → ' + esc(dOnly(m.head_date)) + '，共 ' + (c.commits || 0) + ' 次提交、' + (c.files_tracked || 0) + ' 个被跟踪文件路径</dd>' +
      '<dt>当前 HEAD</dt><dd><span class="mono">' + esc(m.head || '') + '</span>（' + esc(dOnly(m.head_date)) + '）</dd>' +
      '<dt>数据集生成</dt><dd>' + esc(m.generated_at || '') + ' · 模式 ' + esc(m.build_mode || '') + ' · ' + esc(m.build_seconds || '') + ' 秒 · ' + fmtBytes(S.meta && S.meta.bytes) + '</dd>' +
      '<dt>数据集 SHA-256</dt><dd class="mono small">' + esc(S.meta && S.meta.dataset_sha256 || '—') + '</dd>' +
      '</dl></div>' +
      '<div class="card"><h3 style="margin:0 0 8px;font-size:14px">自动跟踪与刷新</h3><ul class="note" style="margin:0;padding-left:18px">' +
      '<li><b>一次性同步</b>：<span class="mono">python -m pipeline.sync</span> — <span class="mono">git ls-remote</span> 检测远端 head，有更新才 <span class="mono">git fetch</span>，只解析新增提交并合并进现有数据集，同时更新 <span class="mono">data/*</span>。</li>' +
      '<li><b>持续轮询</b>：<span class="mono">python -m pipeline.sync --watch --interval 120</span> — 常驻进程按间隔检测并同步；每次同步结果写入 <span class="mono">data/sync_log.jsonl</span>。</li>' +
      '<li><b>本地服务 + 页面刷新</b>：<span class="mono">python -m pipeline.serve --auto-sync 300</span> — 页面右上角「立即同步」调用 <span class="mono">POST /api/sync</span>；页面每 45 秒检查数据集指纹，发现更新自动重载并重绘当前页。</li>' +
      '<li><b>在线托管（GitHub Pages）</b>：<span class="mono">.github/workflows/deploy.yml</span> 按计划检查上游 <span class="mono">robcarver17/reports</span> 的 HEAD；有更新时在 GitHub Actions 内 <span class="mono">git fetch</span> + 增量解析、重建 <span class="mono">data/*</span> 并部署到 GitHub Pages。页面每 60 秒轮询 <span class="mono">data/meta.json</span> 的数据集 SHA-256，发现变化自动重载并重绘当前页。</li>' +
      '<li><b>离线模式</b>：直接双击 <span class="mono">index.html</span> 时通过 <span class="mono">data/store.js</span> 读取数据，可正常浏览但不支持在线同步与原始文件回读（需本地服务）。</li>' +
      '<li><b>全量重建</b>：<span class="mono">python -m pipeline.build --full</span>（约 1 分钟）；远端历史被重写时自动退化为全量重建。</li>' +
      '</ul></div></div>';

    h += '<div class="grid k2 section">' +
      '<div class="card"><h3 style="margin:0 0 8px;font-size:14px">数据管线</h3><div class="note" style="line-height:1.9">' +
      '<span class="mono">repo/</span>（完整 git 克隆，唯一真源）<br>→ <span class="mono">pipeline/gitrepo.py</span>（git log --raw / cat-file 批量读 blob / ls-remote / fetch）<br>' +
      '→ <span class="mono">pipeline/parsers/*</span>（每类报告一个纯函数解析器：文本 → 结构化记录 + 行号 ln + 质量 flags）<br>' +
      '→ <span class="mono">pipeline/build.py</span>（逐提交解析、缺失推断、目录/品种/质量索引、HEAD 正文与 PDF 文本）<br>' +
      '→ <span class="mono">data/dataset.json · data/store.js · data/meta.json</span><br>' +
      '→ <span class="mono">index.html + assets/app.js</span>（本页面）<br>' +
      '<span class="mono">pipeline/sync.py</span> 增量同步；<span class="mono">pipeline/serve.py</span> 本地服务与同步 API。</div>' +
      '<div class="note" style="margin-top:8px">已解析报告：' + D.reports.filter((r) => r.parser && r.id !== 'tempfile').map((r) => esc(r.title)).join('、') + '，以及 <span class="mono">_tempfile_*.pdf</span> 临时产物摘要。</div></div>' +
      '<div class="card"><h3 style="margin:0 0 8px;font-size:14px">可追溯性设计</h3><ul class="note" style="margin:0;padding-left:18px">' +
      '<li>每个提交保存：完整 sha、作者、提交/发布时间、父提交、每个变更文件的 <span class="mono">[路径索引, 状态, blob sha, 字节数]</span>。</li>' +
      '<li>每条解析记录：结构化字段 + <span class="mono">ln</span>（关键小节/表头在原文中的行号）+ <span class="mono">flags</span>（质量标记）+ 解析器版本 <span class="mono">pv</span>。</li>' +
      '<li>每条交易/持仓记录都带有来源提交，界面可打开该提交的全部解析或回读原始文件；报告中心保留每个报告的完整版本历史（提交/blob/大小）。</li>' +
      '<li>质量事件 <span class="mono">quality[]</span> 逐条记录 类型/严重级别/提交/日期/报告/细节，并与提交的 <span class="mono">q</span> 字段互通。</li>' +
      '<li>原始文件回读：本地服务 <span class="mono">/api/report?blob=&amp;path=</span> 直接按 blob 从 git 对象库读取；离线时链接到 GitHub blob 页。</li>' +
      '</ul></div></div>';

    const stats = [['监控提交', c.commits], ['P&L 报告', c.pnl_reports], ['Trade 报告', c.trade_reports], ['含成交的 Trade 报告', c.trade_reports_with_trades], ['Risk 报告', c.risk_reports], ['原始成交行', c.trades], ['唯一订单（去重后）', S.idx.trades.length], ['临时 PDF 产物', c.tmp_artifacts], ['其中 HEAD 现存', c.tmp_present], ['质量警告', c.quality_warn], ['质量提示', c.quality_info]];
    h += '<div class="section"><h3>数据统计</h3><div class="grid k6">' + stats.map((s) => kpi(s[0], n2(s[1] || 0, 0), '')).join('') + '</div></div>';

    // 同步日志
    const slog = (S.status && S.status.sync_log) || [];
    h += '<div class="section"><h3>同步日志 <span class="hint">来自 data/sync_log.jsonl（仅本地服务运行时可见完整历史）</span></h3>';
    if (!slog.length) h += '<div class="banner">暂无同步记录。启动 <span class="mono">python -m pipeline.serve</span> 或 <span class="mono">python -m pipeline.sync --watch</span> 后，每次检测到的更新会记录于此。</div>';
    else h += tbl(['时间（UTC）', '模式', '新 head', '原 head', { t: '新增提交', n: true }, { t: '耗时 s', n: true }], slog.map((s) => '<tr><td class="mono">' + esc(s.at || '') + '</td><td>' + esc(s.mode || '') + '</td><td class="mono">' + esc(String(s.head || '').slice(0, 8)) + '</td><td class="mono">' + esc(String(s.prev_head || '').slice(0, 8)) + '</td><td class="num">' + esc(s.new_commits === undefined ? '—' : s.new_commits) + '</td><td class="num">' + esc(s.seconds === undefined ? '—' : s.seconds) + '</td></tr>').join(''));
    h += '</div>';

    h += '<div class="section"><h3>本地运行命令</h3><div class="card"><pre class="raw" style="max-height:none"># 首次：克隆被监控仓库（repo/ 已随项目提供时无需重复）' +
      '\ngit clone https://github.com/robcarver17/reports.git repo' +
      '\n# 全量构建数据集（生成 data/dataset.json、data/store.js、data/meta.json）' +
      '\npython -m pipeline.build --full' +
      '\n# 增量同步一次（git fetch + 仅解析新提交）' +
      '\npython -m pipeline.sync' +
      '\n# 常驻监视远端，每 120 秒检测一次；有新提交自动同步' +
      '\npython -m pipeline.sync --watch --interval 120' +
      '\n# 启动本地监控服务（页面 + /api/status /api/sync /api/report，可选自动同步）' +
      '\npython -m pipeline.serve --port 8765 --auto-sync 300' +
      '\n# 解析器全量历史验证（开发用）' +
      '\npython _tmp/dev_parse.py trades --nocache' +
      '\n# 单元测试' +
      '\npython -m unittest discover -s tests -v' +
      '\n# 直接打开页面（离线，读取 data/store.js）' +
      '\nstart index.html</pre></div></div>';
    return h;
  }

  // ============================================================ 详情抽屉
  function openDrawer(title, html) {
    $('#drawerTitle').textContent = title;
    $('#drawerBody').innerHTML = html;
    $('#drawer').classList.remove('hidden'); $('#drawer').setAttribute('aria-hidden', 'false');
    $('#backdrop').classList.remove('hidden');
    S.drawerOpen = true;
    $('#drawerBody').scrollTop = 0;
  }
  function closeDrawer() {
    $('#drawer').classList.add('hidden'); $('#drawer').setAttribute('aria-hidden', 'true');
    $('#backdrop').classList.add('hidden'); S.drawerOpen = false;
  }

  function openCommit(sha) {
    const c = S.idx.commitBySha.get(sha) || S.data.commits.find((x) => x.sha === sha || x.short === sha);
    if (!c) return toast('未找到提交 ' + sha);
    const rec = c.rec || {}, D = S.data;
    let h = '<div class="section"><dl class="kv">' +
      '<dt>完整 SHA</dt><dd class="mono">' + esc(c.sha) + ' · ' + ghBlobLink('', c.sha, 'GitHub 提交').replace('/blob/', '/commit/') + '</dd>' +
      '<dt>时间</dt><dd>' + esc(c.date) + (c.cdate && c.cdate !== c.date ? '（提交 ' + esc(c.cdate) + '）' : '') + '</dd>' +
      '<dt>作者</dt><dd>' + esc(c.author || '') + '</dd>' +
      '<dt>主题</dt><dd>' + esc(c.subject || '') + '</dd>' +
      '<dt>父提交</dt><dd class="mono small">' + arr(c.parents).map((p) => esc(p.slice(0, 10))).join(', ') + '</dd>' +
      '<dt>质量标记</dt><dd>' + (arr(c.q).length ? arr(c.q).map((q) => chip(q, (D.flag_defs[q] || {}).sev === 'info' ? 'info' : 'warn')).join('') : '<span class="muted">无</span>') + '</dd>' +
      '<dt>要点</dt><dd class="small">' + JSON.stringify(c.hl || {}) + ' <span class="muted">（pnl=日损益%，tr=订单数，rk=总风险%，cap=资金，brk=对账差异数）</span></dd>' +
      '</dl></div>';

    // 解析摘要
    h += '<div class="section"><h3>解析结果摘要</h3>';
    if (rec.pnl) { const p = rec.pnl; h += '<div class="card" style="margin-bottom:8px"><b>每日损益</b> · 生成 ' + esc(p.produced || '—') + ' · 窗口 ' + esc(p.w_from || '?') + ' → ' + esc(p.w_to || '?') + '<div class="div" style="margin-top:4px">总计 <b class="' + dirCls(p.total) + '">' + pc(p.total, 3) + '</b>（期货 ' + pc(p.futures, 3) + ' / 残差 ' + pc(p.residual, 3) + '）' + (p.flags && p.flags.length ? ' ' + p.flags.map((f) => chip(f.split(':')[0], 'info')).join('') : '') + '</div>' +
      (Object.keys(obj(p.by_instrument)).length ? '<div class="small muted" style="margin-top:4px">' + Object.entries(p.by_instrument).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 8).map((kv) => esc(kv[0]) + ' ' + pc(kv[1], 2)).join(' · ') + '</div>' : '') + '</div>'; }
    if (rec.risk) { const p = rec.risk; h += '<div class="card" style="margin-bottom:8px"><b>风险</b> · 生成 ' + esc(p.produced || '—') + ' · 总风险 <b>' + (isNum(p.total_risk) ? n2(p.total_risk, 1) + '%' : '—') + '</b> · 资金 ' + (isNum(p.capital) ? '$' + n2(p.capital, 0) : '—') + ' · 保证金 ' + (isNum(p.margin_pct) ? n2(p.margin_pct, 1) + '%' : '—') + ' · 持仓 ' + Object.keys(obj(p.instruments)).length + ' 个品种' + (p.flags && p.flags.length ? ' ' + p.flags.map((f) => chip(f.split(':')[0], 'info')).join('') : '') + '</div>'; }
    if (rec.trades) { const p = rec.trades; const list = arr(p.list); h += '<div class="card" style="margin-bottom:8px"><b>成交</b> · 生成 ' + esc(p.produced || '—') + ' · ' + (p.no_trades ? '无交易（No trades）' : list.length + ' 笔订单') + (p.flags && p.flags.length ? ' ' + p.flags.map((f) => chip(f.split(':')[0], 'info')).join('') : '');
      if (list.length) h += tbl(['oid', '品种', '策略', '合约', '方向/手数', { t: '价格', n: true }, '成交时间'], list.slice(0, 30).map((r) => '<tr><td class="mono">' + esc(r.oid) + '</td><td>' + esc(r.code) + '</td><td class="small">' + esc(r.strat) + '</td><td class="mono small">' + esc(r.contract) + '</td><td>' + (Number(r.fill) > 0 ? '买 ' : '卖 ') + Math.abs(Number(r.fill) || 0) + '</td><td class="num mono">' + esc(r.price === null || r.price === undefined ? '—' : r.price) + '</td><td class="mono small">' + esc(r.fill_dt || '—') + '</td></tr>').join('')) + (list.length > 30 ? '<div class="note">… 其余 ' + (list.length - 30) + ' 笔见交易历史页</div>' : '');
      h += '</div>'; }
    if (rec.reconcile) { const p = rec.reconcile, b = obj(p.breaks); h += '<div class="card" style="margin-bottom:8px"><b>对账</b> · 生成 ' + esc(p.produced || '—') + '<div class="small" style="margin-top:4px">Optimal≠Actual：' + esc(arr(b.optimal_actual).join('；') || '无') + '<br>Instrument≠Contract：' + esc(arr(b.instrument_contract).join('；') || '无') + '<br>Broker≠Contract：' + esc(arr(b.broker_contract).join('；') || '无') + '</div>' + (arr(p.opt_breaks).length ? '<div class="small muted" style="margin-top:4px">最优 vs 实际差异行（品种/最优/实际）：' + p.opt_breaks.map((x) => esc(x[0]) + ' ' + esc(x[1]) + '→' + esc(x[2])).join('；') + '</div>' : '') + '</div>'; }
    if (rec.roll) { const p = rec.roll; h += '<div class="card" style="margin-bottom:8px"><b>移仓</b> · ' + esc(p.produced || '—') + ' · 行数 ' + (p.n_rows || 0) + ' · 状态 ' + Object.entries(obj(p.status_counts)).map((kv) => kv[0] + ' ' + kv[1]).join(' / ') + (arr(p.active).length ? '<div class="small" style="margin-top:4px">' + p.active.map((x) => '<span class="chip">' + esc(x[0]) + ' ' + esc(x[1]) + '</span>').join('') + '</div>' : '') + '</div>'; }
    if (rec.status) { const p = rec.status; h += '<div class="card" style="margin-bottom:8px"><b>运行状态</b> · 锁定 ' + esc(arr(p.locked).join(', ') || '无') + ' · 延迟方法 ' + (p.n_delayed_methods || 0) + ' · 交易限制使用 ' + (p.trade_limit_used || 0) + '/' + (p.trade_limit_rows || 0) + ' · 运行中进程 ' + esc(arr(p.running_procs).join(', ') || '无') + ' · 覆盖规则 ' + (p.n_overrides || 0) + '</div>'; }
    if (rec.strategy) { const p = rec.strategy; h += '<div class="card" style="margin-bottom:8px"><b>策略报告</b> · ' + esc(p.strategy || '') + ' · 回测 ' + esc(p.backtest_ts || '') + ' · 生成 ' + esc(p.produced || '') + ' · 最优行 ' + (p.n_optimal_rows || 0) + ' · 小节：' + esc(arr(p.sections).join(' / ')) + '</div>'; }
    if (rec.remove_markets) { const p = rec.remove_markets; h += '<div class="card" style="margin-bottom:8px"><b>品种移除/允许</b> · 阈值 ' + esc(p.threshold) + ' · 移除 ' + arr(p.remove).length + '：' + esc(arr(p.remove).join(', ')) + '</div>'; }
    if (rec.duplicate_markets) { const p = rec.duplicate_markets; h += '<div class="card" style="margin-bottom:8px"><b>重复品种</b> · 对数 ' + (p.n_pairs || 0) + ' · 无变化 ' + (p.n_no_change || 0) + ' · 无可替代 ' + (p.n_no_good || 0) + '</div>'; }
    h += '</div>';

    // 文件列表
    const files = arr(c.files);
    h += '<div class="section"><h3>变更文件 <span class="hint">' + files.length + ' 个</span></h3>' + tbl(['路径', '状态', 'blob', { t: '大小', n: true }, '溯源'], files.map((f) => {
      const path = D.paths[f[0]], blob = f[2], st = f[1], size = f[3];
      return '<tr><td class="mono small wrap">' + esc(path) + '</td><td class="mono">' + esc(st) + '</td><td class="mono small">' + esc(String(blob || '').slice(0, 10)) + '</td><td class="num">' + (st === 'D' ? '—' : fmtBytes(size)) + '</td><td>' + (st === 'D' ? '<span class="muted">已删除</span>' : rawLink(path, blob, c.sha, S.served ? '原始' : 'GitHub') + ' · ' + ghBlobLink(path, c.sha, 'GitHub')) + '</td></tr>';
    }).join('')) + '</div>';

    openDrawer('提交 ' + c.short + ' · ' + dOnly(c.date), h);
  }

  function openTrade(oid) {
    const t = S.idx.tradeByOid.get(Number(oid)) || S.idx.tradeByOid.get(oid);
    if (!t) return toast('未找到订单 ' + oid);
    const r = t.r, c = t.c, D = S.data, cols = (D.docs.meta || {}).trades_slip_cols || {};
    let h = '<div class="section"><dl class="kv">' +
      '<dt>订单号 oid</dt><dd class="mono">' + esc(r.oid) + (t.dup > 1 ? ' <span class="chip warn">在 ' + t.dup + ' 份报告中出现，展示最新一份</span>' : '') + '</dd>' +
      '<dt>品种 / 策略</dt><dd><b>' + esc(r.code) + '</b> · ' + esc(r.strat || '') + (D.instruments[r.code] ? ' <span class="muted small">（' + esc(D.instruments[r.code].n || '') + (D.instruments[r.code].a ? ' · ' + esc(D.instruments[r.code].a) : '') + '）</span>' : '') + '</dd>' +
      '<dt>合约</dt><dd class="mono">' + esc(r.contract || '') + (r.legs ? ' · 腿 ' + esc(arr(r.legs).join(' / ')) : '') + '</dd>' +
      '<dt>方向 / 手数</dt><dd>' + (Number(r.fill) > 0 ? '<span class="chip buy">买入</span>' : Number(r.fill) < 0 ? '<span class="chip sell">卖出</span>' : '') + ' ' + esc(r.fill) + '</dd>' +
      '<dt>成交价</dt><dd class="mono">' + esc(r.price === null || r.price === undefined ? '—' : r.price) + '</dd>' +
      '<dt>成交时间</dt><dd class="mono">' + esc(r.fill_dt || '—') + '</dd>' +
      (r.parent_dt ? '<dt>父订单时间</dt><dd class="mono">' + esc(r.parent_dt) + '</dd>' : '') +
      (r.submit_dt ? '<dt>提交经纪商时间</dt><dd class="mono">' + esc(r.submit_dt) + '</dd>' : '') +
      (r.delay_s !== undefined ? '<dt>延迟（提交→成交）</dt><dd>' + (isNum(r.delay_s) ? n2(r.delay_s, 3) + ' 秒' : '—') + (isNum(r.submit_gen) ? ' · submit_gen ' + esc(r.submit_gen) : '') + '</dd>' : '') +
      '<dt>质量标记</dt><dd>' + ((arr(c.rec.trades && c.rec.trades.flags)).length ? c.rec.trades.flags.map((f) => chip(f.split(':')[0], 'info')).join('') : '<span class="muted">无</span>') + '</dd>' +
      '<dt>来源</dt><dd>提交 <a href="' + GITHUB + '/commit/' + c.sha + '" target="_blank" rel="noopener" class="mono">' + esc(c.short) + '</a> · ' + esc(dOnly(c.date)) + ' · Trade_report blob <span class="mono">' + esc(String(((arr(c.files).find((f) => D.paths[f[0]] === 'Trade_report')) || [0, '', ''])[2] || '').slice(0, 12)) + '</span> ' +
      (() => { const f = arr(c.files).find((x) => D.paths[x[0]] === 'Trade_report'); return f ? '· ' + rawLink('Trade_report', f[2], c.sha, S.served ? '原始报告' : 'GitHub 报告') + ' · ' + ghBlobLink('Trade_report', c.sha, 'GitHub') : ''; })() + '　<button class="btn sm" data-act="commit" data-sha="' + esc(c.sha) + '">查看该提交全部解析</button></dd>' +
      '</dl></div>';

    const slip = (arr(r.st).length || arr(r.sv).length || arr(r.sc).length);
    if (slip) {
      const block = (key, title) => {
        const cname = arr(cols[key]); const vals = arr(r[key]);
        if (!vals.length) return '';
        return '<div class="muted small" style="margin:8px 0 3px">' + esc(title) + (cname.length ? ' <span class="muted">（列名取自最近一次含滑点表的 Trade_report：' + escapedList(cname) + '）</span>' : '') + '</div>' +
          tbl(cname.length ? cname : vals.map((_, i) => 'c' + i), ['<tr>' + vals.map((v) => '<td class="num mono">' + (isNum(v) ? n2(v, 4) : '—') + '</td>').join('') + '</tr>']);
      };
      h += '<div class="section"><h3>滑点明细 <span class="hint">与 Trade_report 的 Slippage 小节一一对应</span></h3>' +
        block('st', 'Slippage (ticks per lot)') + block('sv', 'Slippage (normalised by annual vol, BP of annual SR)') + block('sc', 'Slippage (In base currency)') +
        '<div class="note" style="margin-top:6px">空值（null）表示该报告版本对应单元格为空/不适用（如无延迟或旧版缺列）。</div></div>';
    } else {
      h += '<div class="banner" style="margin-top:8px">该订单来自早期报告版本，不含滑点明细表（仅 Broker orders / Delays）。</div>';
    }

    // 同 oid 其它出现
    const otherOcc = [];
    if (t.dup > 1) {
      for (const cc of S.data.commits) {
        if (cc.sha === c.sha) continue;
        for (const rr of arr(cc.rec && cc.rec.trades && cc.rec.trades.list)) if (rr.oid === r.oid) otherOcc.push({ cc, rr });
      }
    }
    if (otherOcc.length) {
      h += '<div class="section"><h3>该订单在其他报告中的记录 <span class="hint">用于核对重复上报时的字段差异</span></h3>' +
        tbl(['提交', '日期', { t: '手数', n: true }, { t: '价格', n: true }, '成交时间', '延迟', { t: '滑点合计', n: true }], otherOcc.map((o) => '<tr><td class="mono">' + esc(o.cc.short) + '</td><td>' + esc(dOnly(o.cc.date)) + '</td><td class="num">' + esc(o.rr.fill) + '</td><td class="num mono">' + esc(o.rr.price) + '</td><td class="mono small">' + esc(o.rr.fill_dt) + '</td><td class="num">' + (isNum(o.rr.delay_s) ? n2(o.rr.delay_s, 2) : '—') + '</td><td class="num">' + (isNum(slipTotal(o.rr)) ? signed(slipTotal(o.rr), 2) : '—') + '</td></tr>').join('')) + '</div>';
    }
    openDrawer('订单 #' + r.oid + ' · ' + r.code, h);
  }
  function escapedList(a) { return arr(a).map((x) => esc(x)).join(' , '); }

  // ============================================================ 主渲染
  function render() {
    if (!S.data) return;
    const tab = S.tab;
    const fb = $('#filterbar');
    const showFilter = ['timeline', 'trades', 'positions', 'pnl', 'quality', 'reports'].indexOf(tab) >= 0;
    fb.classList.toggle('hidden', !showFilter);
    $$('#nav button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
    const titles = { overview: '总览', timeline: '提交时间线', trades: '交易历史', positions: '持仓与风险', pnl: '收益曲线', reports: '报告中心', quality: '数据质量', about: '说明与溯源' };
    $('#pageTitle').textContent = titles[tab] || tab;
    let html = '';
    try {
      if (tab === 'overview') html = viewOverview();
      else if (tab === 'timeline') html = viewTimeline();
      else if (tab === 'trades') html = viewTrades();
      else if (tab === 'positions') html = viewPositions();
      else if (tab === 'pnl') html = viewPnl();
      else if (tab === 'reports') html = viewReports();
      else if (tab === 'quality') html = viewQuality();
      else if (tab === 'about') html = viewAbout();
      $('#view').innerHTML = html;
      $$('details.acc').forEach((d) => { /* 保留默认展开状态 */ });
    } catch (e) {
      console.error(e);
      $('#view').innerHTML = '<div class="banner warn">页面渲染出错：' + esc(e && e.message || e) + '</div>';
    }
    updateFilterRes();
    updateHead();
  }
  function updateFilterRes() {
    const el = $('#fRes'); if (!el) return;
    const f = S.filters;
    el.textContent = (f.from || f.to || f.inst || f.kw) ? '筛选中' : '';
  }
  function updateHead() {
    const D = S.data, m = D.meta, c = m.counts || {};
    $('#headInfo').textContent = '共 ' + (c.commits || 0) + ' 次提交 · ' + dOnly(m.first_date) + ' → ' + dOnly(m.head_date) + ' · 最新提交 ' + (m.head_short || '') + ' · 数据生成 ' + (m.generated_at || '');
    const sha = (S.meta && S.meta.dataset_sha256) || '';
    const modeTxt = S.served ? '本地服务模式' : (S.hosted ? '在线托管（GitHub Pages）' : '离线模式（store.js）');
    $('#sideFoot').innerHTML = '数据集 ' + (S.dataSha ? S.dataSha.slice(0, 8) : (sha ? sha.slice(0, 8) : '—')) + '<br>构建 ' + esc(m.build_mode || '—') + ' · ' + fmtBytes(S.meta && S.meta.bytes) + '<br>' + modeTxt;
    const st = S.status;
    const fr = $('#freshness');
    if (S.served && st && st.syncing) fr.innerHTML = '<span class="spin"></span>同步中…';
    else if (!S.served && S.hosted) fr.innerHTML = '<i class="dot"></i>在线数据 · ' + esc(dOnly(m.generated_at));
    else if (!S.served) fr.innerHTML = '<i class="dot off"></i>离线数据 · ' + esc(dOnly(m.generated_at));
    else fr.innerHTML = '<i class="dot"></i>已连接本地服务 · ' + esc(dOnly(m.generated_at));
    const btn = $('#btnSync');
    if (!S.served) {
      btn.disabled = true; btn.textContent = '自动同步中';
      btn.title = S.hosted ? '在线托管模式：GitHub Actions 定时检查上游仓库并自动重建部署；本页每 60 秒轮询数据指纹，有更新会自动刷新。本地运行 python -m pipeline.serve 可手动触发同步。' : '离线模式不支持同步：请运行 python -m pipeline.serve 后通过 http://127.0.0.1:8765 访问';
    } else {
      btn.disabled = !!(st && st.syncing); btn.textContent = (st && st.syncing) ? '同步中…' : '立即同步'; btn.title = '触发一次 git fetch + 增量解析';
    }
  }
  function paintFilterInputs() {
    $('#fFrom').value = S.filters.from || ''; $('#fTo').value = S.filters.to || '';
    $('#fInst').value = S.filters.inst || ''; $('#fKw').value = S.filters.kw || '';
  }

  // ============================================================ 事件
  function bindEvents() {
    $('#nav').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-tab]'); if (!b) return;
      S.tab = b.dataset.tab; closeDrawer(); render();
      if (location.hash !== '#' + S.tab) history.replaceState(null, '', '#' + S.tab);
      window.scrollTo(0, 0);
    });
    const onFilter = () => {
      S.filters.from = $('#fFrom').value; S.filters.to = $('#fTo').value;
      S.filters.inst = $('#fInst').value; S.filters.kw = $('#fKw').value.trim();
      S.limits = {}; render();
    };
    ['#fFrom', '#fTo', '#fInst'].forEach((s) => $(s).addEventListener('change', onFilter));
    let kwT; $('#fKw').addEventListener('input', () => { clearTimeout(kwT); kwT = setTimeout(onFilter, 220); });
    $('#fReset').addEventListener('click', () => { S.filters = { from: '', to: '', inst: '', kw: '' }; paintFilterInputs(); S.limits = {}; render(); });
    $('#btnReload').addEventListener('click', async () => { toast('重新载入数据…'); await loadData('reload'); render(); toast('已载入最新数据'); });
    $('#btnSync').addEventListener('click', triggerSync);
    $('#drawerClose').addEventListener('click', closeDrawer);
    $('#backdrop').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });

    // 事件委托
    document.addEventListener('click', (e) => {
      const t = e.target.closest('[data-act]'); if (!t) return;
      const act = t.dataset.act;
      if (act === 'commit') { e.preventDefault(); openCommit(t.dataset.sha); }
      else if (act === 'trade') { e.preventDefault(); openTrade(t.dataset.oid); }
      else if (act === 'rep') { S.repSel = t.dataset.id; S.limits.repver = LIMIT_DEFAULT.repver; render(); }
      else if (act === 'tab') { S.tab = t.dataset.tab; closeDrawer(); render(); window.scrollTo(0, 0); }
      else if (act === 'more') {
        const k = t.dataset.kind;
        const cur = S.limits[k] || LIMIT_DEFAULT[k] || 100;
        S.limits[k] = cur + (k === 'repver' ? 100 : 300);
        render();
        const kk = k; // 重新渲染后滚动位置近似保留（简单处理）
        const btn = document.querySelector('[data-act="more"][data-kind="' + kk + '"]'); if (btn) btn.scrollIntoView({ block: 'center' });
      }
    });
  }

  // ============================================================ 数据加载 / 同步
  async function probeLocalApi() {
    if (location.protocol === 'file:') return false;
    try {
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 4000);
      const r = await fetch('/api/status?t=' + Date.now(), { cache: 'no-store', signal: ctrl.signal });
      clearTimeout(tm);
      if (!r.ok) return false;
      const j = await r.json();
      if (j && j.ok) { S.status = j; return true; }
    } catch (e) {}
    return false;
  }
  async function fetchJson(url) {
    const r = await fetch(url, { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }
  async function loadData(force) {
    let d = null;
    const offline = location.protocol === 'file:';
    const local = offline ? false : await probeLocalApi();
    S.served = local; S.hosted = !offline && !local;
    if (!offline) {
      const embedded = window.RC_DATA || null;
      // 本地服务 / 手动重载 / 自动刷新 或 没有内嵌数据时才走网络；静态托管首屏直接用 store.js，避免重复下载 13MB
      if (local || force === 'reload' || force === 'auto-net' || !embedded) {
        try { d = await fetchJson('data/dataset.json?t=' + Date.now()); } catch (e) { d = null; }
      }
      if (!d && embedded) { d = embedded; if (force !== 'reload' && force !== 'auto-net') S.served = false; }
    }
    if (!d) d = window.RC_DATA || null;
    if (!d) throw new Error('未找到数据：请先运行 python -m pipeline.build --full，或通过 python -m pipeline.serve 访问');
    const prevHead = S.data ? S.data.meta.head + '|' + S.data.meta.generated_at : null;
    S.data = d;
    S.meta = d.meta;
    if (S.served) S.dataSha = null;
    S.idx = buildIndex(d);
    // 品种下拉
    const sel = $('#fInst');
    const codes = Object.keys(d.instruments || {}).sort();
    sel.innerHTML = '<option value="">全部品种</option>' + codes.map((c) => '<option value="' + esc(c) + '">' + esc(c) + (d.instruments[c] && d.instruments[c].a ? ' · ' + esc(d.instruments[c].a) : '') + '</option>').join('');
    if (S.filters.inst && codes.indexOf(S.filters.inst) < 0) S.filters.inst = '';
    paintFilterInputs();
    if ((force === 'auto' || force === 'auto-net' || force === 'reload') && prevHead && prevHead !== (d.meta.head + '|' + d.meta.generated_at)) toast('检测到新数据，已自动刷新');
  }

  async function fetchStatus() {
    if (!S.served) return null;
    try {
      const r = await fetch('/api/status?t=' + Date.now(), { cache: 'no-store' });
      if (!r.ok) return null;
      const j = await r.json();
      S.status = j;
      const msha = j.meta && j.meta.dataset_sha256;
      if (msha && !S.dataSha) S.dataSha = msha;
      else if (msha && S.dataSha && msha !== S.dataSha) {
        // 数据集已更新（例如后台 watch 或同步任务完成）
        await loadData('auto'); render();
        const j2 = await (await fetch('/api/status?t=' + Date.now(), { cache: 'no-store' })).json();
        S.status = j2; if (j2.meta) S.dataSha = j2.meta.dataset_sha256 || null;
      }
      updateHead();
      return j;
    } catch (e) { return null; }
  }

  async function triggerSync() {
    if (!S.served) {
      if (S.hosted) { const ch = await staticPoll(true); toast(ch ? '数据已更新，已刷新' : '已是最新的已部署数据（上游仓库由 GitHub Actions 定时检查并自动重建）'); }
      else toast('离线模式不支持同步：请运行 python -m pipeline.serve 后通过 http://127.0.0.1:8765 访问');
      return;
    }
    try {
      const r = await fetch('/api/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const j = await r.json();
      if (!j.started) { if (j.reason === 'already_syncing') toast('已有同步任务在运行，请稍候'); }
      else { S.status = Object.assign({}, S.status, { syncing: true }); updateHead(); pollSync(); }
    } catch (e) { toast('触发同步失败：' + (e && e.message || e)); }
  }
  let pollTimer = null;
  function pollSync() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(async () => {
      const j = await fetchStatus();
      if (!j) { toast('无法连接本地服务'); return; }
      if (j.syncing) { pollSync(); return; }
      if (j.last_error) { toast('同步失败：' + j.last_error); }
      else if (j.last_result) {
        const r = j.last_result;
        if (r.changed) { await loadData('auto'); render(); toast('同步完成：新增 ' + (r.new_commits || 0) + ' 个提交（' + (r.mode || '') + '，' + (r.seconds || 0) + ' 秒）'); }
        else if (r.error) toast('同步未完成：' + r.error);
        else toast('已是最新，远端没有新提交');
      }
      updateHead();
    }, 1500);
  }

  // 静态托管（GitHub Pages）下的自动刷新：轮询 data/meta.json 的数据集指纹
  async function staticPoll(manual) {
    if (S.served || location.protocol === 'file:') return false;
    try {
      const m = await fetchJson('data/meta.json?t=' + Date.now());
      const msha = m && m.dataset_sha256;
      if (!msha) return false;
      if (!S.dataSha) { S.dataSha = msha; updateHead(); return false; }
      if (msha !== S.dataSha) {
        await loadData('reload');
        S.dataSha = msha;
        render();
        return true;
      }
    } catch (e) {}
    if (manual) { /* 手动点按：无论是否变化都刷新一次数据 */ }
    return false;
  }

  // ============================================================ 启动
  (async function boot() {
    bindEvents();
    try {
      await loadData();
    } catch (e) {
      $('#view').innerHTML = '<div class="banner warn">' + esc(e.message || e) + '</div>';
      $('#headInfo').textContent = '加载失败'; return;
    }
    const hash = (location.hash || '').replace('#', '');
    if (hash && ['overview', 'timeline', 'trades', 'positions', 'pnl', 'reports', 'quality', 'about'].indexOf(hash) >= 0) S.tab = hash;
    render();
    if (S.served) {
      fetchStatus();
      setInterval(() => { if (!document.hidden) fetchStatus(); }, 45000);
    } else if (S.hosted) {
      await staticPoll(false);
      setInterval(() => { if (!document.hidden) staticPoll(false); }, 60000);
    }
  })();
})();
