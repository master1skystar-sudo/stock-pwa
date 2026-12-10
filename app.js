/* ============================================================================
 * [Stock] 통합 주식 분석 — PWA 앱 스크립트
 * ----------------------------------------------------------------------------
 * 같은 UI/계산 규칙을 두 가지 환경에서 그대로 씁니다.
 *
 *   1) 백엔드 모드   : `api/ping` 이 살아 있으면(app.py) 서버가 계산한 스냅샷 사용
 *   2) 정적 PWA 모드 : GitHub Pages·정적 호스팅·오프라인. 관심종목·마지막 스냅샷은
 *                     localStorage 에 저장하고, 업데이트는 공개 시세(야후 파이낸스
 *                     chart API)를 CORS 프록시 경유로 받아 브라우저에서 직접 계산.
 *
 * 계산 함수(buildItem 이하)는 app.py 의 build_item 과 같은 규칙을 옮긴 것입니다.
 * ========================================================================== */
(function () {
  "use strict";

  var DATA = null, CUR = null, TAB = 0, ADDING = false, CONFIRM = false;
  var MODE = "boot"; /* boot | backend | static */
  var LS_SNAP = "stock.pwa.snapshot.v1";
  var $ = function (id) { return document.getElementById(id); };

  /* ============================== 공통 유틸 ============================== */
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  function num(v, dec) {
    if (v === null || v === undefined || isNaN(v)) return "—";
    return Number(v).toLocaleString("ko-KR", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }
  function isIdx(it) { return it && it.kind === "index"; }
  function priceText(it, v) {
    if (v === null || v === undefined) return "—";
    var dec = 2;
    if (!isIdx(it) && it.currency === "KRW") dec = 0;
    if (it && it.symbol === "KRW=X") dec = 2;
    return num(v, dec);
  }
  function pctText(v, dec) {
    if (v === null || v === undefined || isNaN(v)) return "—";
    var n = Number(v);
    return (n > 0 ? "+" : "") + n.toFixed(dec === undefined ? 2 : dec) + "%";
  }
  function cls(v) { return v > 0 ? "up" : (v < 0 ? "down" : "flat"); }
  function arrow(v) { return v > 0 ? "▲" : (v < 0 ? "▼" : "—"); }
  function curSym(it) { return it.currency === "KRW" ? "원" : (it.currency === "USD" ? "USD" : it.currency); }
  function capText(it) {
    var f = it.fundamentals || {};
    if (f.marketCapText) return f.marketCapText;
    var v = f.marketCap;
    if (!v) return "—";
    if (it.currency === "KRW") {
      if (v >= 1e12) return (v / 1e12).toFixed(1) + "조";
      if (v >= 1e8) return Math.round(v / 1e8) + "억";
      return num(v, 0);
    }
    if (v >= 1e12) return "$" + (v / 1e12).toFixed(2) + "T";
    if (v >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
    if (v >= 1e6) return "$" + (v / 1e6).toFixed(1) + "M";
    return "$" + num(v, 0);
  }
  function volText(v) {
    if (v === null || v === undefined || isNaN(v)) return "—";
    if (v >= 1e8) return (v / 1e8).toFixed(2) + "억";
    if (v >= 1e4) return (v / 1e4).toFixed(0) + "만";
    return num(v, 0);
  }
  function ago(iso) {
    if (!iso) return "";
    var t = new Date(iso).getTime();
    if (isNaN(t)) return "";
    var d = (Date.now() - t) / 1000;
    if (d < 60) return "방금";
    if (d < 3600) return Math.floor(d / 60) + "분 전";
    if (d < 86400) return Math.floor(d / 3600) + "시간 전";
    if (d < 172800) return "어제";
    var dt = new Date(iso);
    return (dt.getMonth() + 1) + "." + dt.getDate();
  }
  function hhmm(iso) {
    if (!iso) return "—";
    var t = new Date(iso);
    if (isNaN(t.getTime())) return "—";
    var parts = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(t);
    var o = {};
    parts.forEach(function (p) { o[p.type] = p.value; });
    return o.month + "." + o.day + " " + o.hour + ":" + o.minute;
  }
  function timeKST(iso) {
    if (!iso) return "--:--";
    var t = new Date(iso);
    if (isNaN(t.getTime())) return "--:--";
    return new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hour12: false }).format(t);
  }
  function bySym(sym) {
    if (!DATA) return null;
    var all = (DATA.items || []).concat(DATA.indices || []);
    for (var i = 0; i < all.length; i++) { if (all[i].symbol === sym) return all[i]; }
    return null;
  }
  function watchSyms() {
    return (DATA && DATA.items ? DATA.items : []).map(function (it) { return it.symbol; });
  }
  function isIndexSym(sym) { return Object.prototype.hasOwnProperty.call(INDEX_META, sym); }

  /* ============================== SVG 차트 ============================== */
  function sparkSVG(vals, color, height) {
    if (!vals || vals.length < 2) return "";
    var w = 100, h = height || 34, min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
    var span = max - min || 1, pad = 3;
    var pts = vals.map(function (v, i) {
      var x = (i / (vals.length - 1)) * w;
      var y = h - pad - ((v - min) / span) * (h - pad * 2);
      return [x, y];
    });
    var line = pts.map(function (p, i) { return (i ? "L" : "M") + p[0].toFixed(2) + " " + p[1].toFixed(2); }).join("");
    var area = line + "L" + w + " " + h + "L0 " + h + "Z";
    return '<svg class="spark" viewBox="0 0 ' + w + " " + h + '" preserveAspectRatio="none" aria-hidden="true">'
      + '<path d="' + area + '" fill="' + color + '" opacity="0.09"></path>'
      + '<path d="' + line + '" fill="none" stroke="' + color + '" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round"></path>'
      + "</svg>";
  }
  function bigChart(vals, color) {
    if (!vals || vals.length < 2) return "";
    var w = 320, h = 118, min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
    var span = max - min || 1, top = 8, bot = 8;
    var pts = vals.map(function (v, i) {
      return [(i / (vals.length - 1)) * w, h - bot - ((v - min) / span) * (h - top - bot)];
    });
    var line = pts.map(function (p, i) { return (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1); }).join("");
    var area = line + "L" + w + " " + h + "L0 " + h + "Z";
    var grid = "";
    for (var g = 1; g <= 3; g++) {
      var y = (h / 4) * g;
      grid += '<line x1="0" y1="' + y + '" x2="' + w + '" y2="' + y + '" stroke="currentColor" stroke-opacity="0.09" stroke-width="1" vector-effect="non-scaling-stroke"></line>';
    }
    var last = pts[pts.length - 1];
    return '<svg class="chart60" viewBox="0 0 ' + w + " " + h + '" preserveAspectRatio="none" aria-hidden="true">'
      + '<g style="color:var(--line2)">' + grid + "</g>"
      + '<path d="' + area + '" fill="' + color + '" opacity="0.10"></path>'
      + '<path d="' + line + '" fill="none" stroke="' + color + '" stroke-width="1.7" vector-effect="non-scaling-stroke"></path>'
      + '<circle cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="2.4" fill="' + color + '"></circle>'
      + "</svg>";
  }

  /* ============================ 데이터 계층 ============================ */

  var CFG = window.STOCK_CONFIG || {};

  function apiURL(path) {
    var base = (CFG.apiBase || "").replace(/\/$/, "");
    return (base ? base + "/" : "") + path;
  }

  function mkErr(kind, msg) {
    var e = new Error(msg || kind);
    e.kind = kind || "error";
    return e;
  }

  /* localStorage 안전 래퍼 (사생활 보호 모드·용량 초과에서도 앱이 죽지 않게) */
  function lsGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }
  function lsSet(key, val) {
    try { window.localStorage.setItem(key, val); return true; } catch (e) { return false; }
  }
  function readSnapshot() {
    var raw = lsGet(LS_SNAP);
    if (!raw) return null;
    try {
      var d = JSON.parse(raw);
      return (d && d.items) ? d : null;
    } catch (e) { return null; }
  }
  function saveSnapshot(d) {
    if (!d || !d.items) return;
    lsSet(LS_SNAP, JSON.stringify(d));
  }
  function tsOf(d) {
    if (!d || !d.updatedAt) return 0;
    var t = new Date(d.updatedAt).getTime();
    return isNaN(t) ? 0 : t;
  }

  function fetchJSON(url, opts, ms) {
    return new Promise(function (resolve, reject) {
      var ctrl = null;
      var timer = null;
      var done = false;
      function finish(err, val) {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (err) reject(err); else resolve(val);
      }
      var o = { method: (opts && opts.method) || "GET", cache: "no-store" };
      if (opts && opts.headers) o.headers = opts.headers;
      if (opts && opts.body !== undefined) o.body = opts.body;
      if (opts && opts.mode) o.mode = opts.mode;
      try {
        if (typeof AbortController !== "undefined") {
          ctrl = new AbortController();
          o.signal = ctrl.signal;
        }
      } catch (e) { ctrl = null; }
      timer = setTimeout(function () {
        try { if (ctrl) ctrl.abort(); } catch (e) {}
        finish(mkErr("timeout"));
      }, ms || 8000);

      fetch(url, o).then(function (r) {
        if (!r.ok) {
          var e2 = mkErr(r.status === 404 ? "notfound" : "http");
          e2.status = r.status;
          finish(e2);
          return;
        }
        var ct = (r.headers.get("content-type") || "").toLowerCase();
        if (ct.indexOf("json") < 0) { finish(mkErr("notjson")); return; }
        r.json().then(function (j) { finish(null, j); }, function () { finish(mkErr("notjson")); });
      }, function () { finish(mkErr("network")); });
    });
  }

  /* ---- 백엔드 판별: api/ping → (없으면) api/load ---- */
  function probeBackend() {
    return fetchJSON(apiURL("api/ping"), { method: "GET" }, 2500).then(function (d) {
      if (d && d.ok) return d;
      throw mkErr("notjson");
    }).catch(function () {
      return fetchJSON(apiURL("api/load"), { method: "GET" }, 3500).then(function (d) {
        if (d && d.items) return { ok: true, mode: "backend", legacy: true };
        throw mkErr("notjson");
      });
    });
  }

  /* ---- 정적 모드: 같은 사이트의 snapshot.json(있으면) ---- */
  function loadStaticSnapshot() {
    var url = CFG.snapshotUrl === undefined ? "snapshot.json" : CFG.snapshotUrl;
    if (!url) return Promise.reject(mkErr("notfound"));
    return fetchJSON(url, { method: "GET" }, 6000).then(function (d) {
      if (d && d.items) return d;
      throw mkErr("notjson");
    });
  }

  /* ---- 정적 모드: 야후 파이낸스 차트 (직접 → CORS 프록시 순서) ---- */
  var DEFAULT_PROXIES = [
    "https://api.allorigins.win/raw?url={url}",
    "https://corsproxy.io/?url={url}",
    "https://api.codetabs.com/v1/proxy?quest={url}"
  ];
  var PROXIES = (CFG.proxies && CFG.proxies.length ? CFG.proxies : DEFAULT_PROXIES).map(function (tpl) {
    return function (u) {
      return tpl.indexOf("{url}") >= 0 ? tpl.replace("{url}", encodeURIComponent(u)) : tpl + encodeURIComponent(u);
    };
  });
  var NET = { direct: true, order: null };

  function chartURL(sym) {
    return "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(sym) + "?range=1y&interval=1d";
  }

  function fetchChart(sym) {
    var direct = chartURL(sym);
    var order = NET.order || PROXIES.map(function (_, i) { return i; });
    var attempts = [];
    if (NET.direct) attempts.push({ url: direct, proxy: -1 });
    order.forEach(function (i) { attempts.push({ url: PROXIES[i](direct), proxy: i }); });

    var sawNotFound = false;
    var last = mkErr("network");

    function step(k) {
      if (k >= attempts.length) throw (sawNotFound ? mkErr("notfound") : last);
      var a = attempts[k];
      return fetchJSON(a.url, { method: "GET", mode: "cors" }, 5000).then(function (j) {
        var res = j && j.chart && j.chart.result && j.chart.result[0];
        if (!res) throw mkErr("notfound");
        if (a.proxy < 0) {
          NET.direct = true;
        } else {
          NET.direct = false;
          NET.order = [a.proxy].concat(order.filter(function (x) { return x !== a.proxy; }));
        }
        return res;
      }).catch(function (e) {
        if (e && e.kind === "notfound") sawNotFound = true;
        else last = e || last;
        return Promise.resolve().then(function () { return step(k + 1); });
      });
    }
    return Promise.resolve().then(function () { return step(0); });
  }

  function mapLimit(list, limit, fn) {
    return new Promise(function (resolve) {
      var i = 0, active = 0, out = new Array(list.length);
      if (!list.length) { resolve(out); return; }
      function pump() {
        while (active < limit && i < list.length) {
          (function (idx) {
            i++; active++;
            Promise.resolve().then(function () { return fn(list[idx], idx); })
              .then(function (v) { out[idx] = v; }, function () { out[idx] = null; })
              .then(function () { active--; if (i >= list.length && active === 0) resolve(out); else pump(); });
          })(i);
        }
      }
      pump();
    });
  }

  /* ====================== 계산 엔진 (app.py 포팅) ====================== */
  var INDEX_META = {
    "^KS11": ["코스피", "KOSPI"],
    "^KQ11": ["코스닥", "KOSDAQ"],
    "^GSPC": ["S&P 500", "SPX"],
    "^IXIC": ["나스닥", "IXIC"],
    "KRW=X": ["원/달러", "USD/KRW"]
  };
  var INDEX_SYMBOLS = ["^KS11", "^KQ11", "^GSPC", "^IXIC", "KRW=X"];

  var NAME_KO = {
    "005930.KS": "삼성전자", "000660.KS": "SK하이닉스", "035420.KS": "NAVER",
    "035720.KS": "카카오", "005380.KS": "현대차", "051910.KS": "LG화학",
    "207940.KS": "삼성바이오로직스", "373220.KS": "LG에너지솔루션", "006400.KS": "삼성SDI",
    "068270.KS": "셀트리온", "005490.KS": "POSCO홀딩스", "012330.KS": "현대모비스",
    "035250.KQ": "강원랜드", "293490.KQ": "카카오게임즈",
    NVDA: "엔비디아", AAPL: "애플", TSLA: "테슬라", MSFT: "마이크로소프트",
    GOOGL: "구글", AMZN: "아마존", META: "메타", SPY: "S&P500 ETF", QQQ: "나스닥100 ETF"
  };
  var EXCHANGE_LABEL = {
    NMS: "NASDAQ", NGM: "NASDAQ", NCM: "NASDAQ", NYQ: "NYSE",
    PCX: "NYSE Arca", ASE: "AMEX", KSC: "KRX", KOE: "KOSDAQ", KSE: "KRX", CCY: "FX"
  };
  var POS_WORDS = ["호실적", "사상 최대", "최고치", "목표가 상향", "수주", "흑자", "성장", "상승", "급등", "매수", "개선", "돌파", "신고가", "수혜", "기대", "훈풍", "beat", "surge", "record", "upgrade", "rally", "growth", "profit", "buy"];
  var NEG_WORDS = ["우려", "하락", "급락", "적자", "목표가 하향", "리콜", "소송", "조사", "부진", "악화", "손실", "경고", "위기", "매도", "규제", "차익", "miss", "plunge", "downgrade", "lawsuit", "probe", "loss", "warning", "sell"];

  function rd(v, nd) {
    if (v === null || v === undefined) return null;
    var f = Number(v);
    if (isNaN(f) || !isFinite(f)) return null;
    var m = Math.pow(10, nd === undefined ? 4 : nd);
    return Math.round(f * m) / m;
  }
  function mean(a) {
    var s = 0, n = 0;
    for (var i = 0; i < a.length; i++) { if (a[i] !== null && a[i] !== undefined && !isNaN(a[i])) { s += a[i]; n++; } }
    return n ? s / n : null;
  }
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function pctStr(v, nd) { return (v > 0 ? "+" : "") + v.toFixed(nd === undefined ? 1 : nd) + "%"; }
  function pstdev(a) {
    if (!a.length) return 0;
    var m = mean(a), s = 0;
    for (var i = 0; i < a.length; i++) s += (a[i] - m) * (a[i] - m);
    return Math.sqrt(s / a.length);
  }
  function pad2(n) { return (n < 10 ? "0" : "") + n; }

  function barsOf(res) {
    var stamps = res.timestamp || [];
    var q = (((res.indicators || {}).quote) || [{}])[0] || {};
    var closes = q.close || [], opens = q.open || [], highs = q.high || [], lows = q.low || [], vols = q.volume || [];
    function at(arr, i) { return i < arr.length ? arr[i] : null; }
    var out = [];
    for (var i = 0; i < stamps.length; i++) {
      var c = at(closes, i);
      if (c === null || c === undefined || !(c > 0)) continue;
      out.push({ t: stamps[i], o: at(opens, i), h: at(highs, i), l: at(lows, i), v: at(vols, i), c: c });
    }
    return out;
  }

  function rsi14(closes, period) {
    period = period || 14;
    if (closes.length < period + 1) return null;
    var gains = [], losses = [];
    for (var i = 1; i < closes.length; i++) {
      var d = closes[i] - closes[i - 1];
      gains.push(Math.max(d, 0));
      losses.push(Math.max(-d, 0));
    }
    var ag = mean(gains.slice(0, period));
    var al = mean(losses.slice(0, period));
    for (var j = period; j < gains.length; j++) {
      ag = (ag * (period - 1) + gains[j]) / period;
      al = (al * (period - 1) + losses[j]) / period;
    }
    if (ag === null || al === null) return null;
    if (al === 0) return 100;
    var rs = ag / al;
    return 100 - 100 / (1 + rs);
  }

  function volatility(closes, window_) {
    window_ = window_ || 21;
    if (closes.length < window_ + 1) return null;
    var rets = [];
    for (var i = closes.length - window_; i < closes.length; i++) {
      if (closes[i - 1]) rets.push(closes[i] / closes[i - 1] - 1);
    }
    if (rets.length < 5) return null;
    return pstdev(rets) * Math.sqrt(252) * 100;
  }

  function scoreValue(fund) {
    var per = fund.per, pbr = fund.pbr, dy = fund.divYield;
    if (per === null || per === undefined) { if (pbr === null || pbr === undefined) return [50, "밸류에이션 데이터가 없어 중립 — 52주 위치로만 참고"]; }
    var score = 50, bits = [];
    if (per !== null && per !== undefined && per > 0) {
      if (per <= 8) score += 26; else if (per <= 12) score += 16; else if (per <= 18) score += 6;
      else if (per <= 25) score -= 4; else if (per <= 35) score -= 12; else score -= 20;
      bits.push("PER " + per.toFixed(1) + "배");
    } else if (per !== null && per !== undefined && per <= 0) {
      score -= 14; bits.push("PER 적자");
    }
    if (pbr !== null && pbr !== undefined && pbr > 0) {
      if (pbr <= 1) score += 12; else if (pbr <= 2) score += 5; else if (pbr <= 4) score -= 4; else score -= 10;
      bits.push("PBR " + pbr.toFixed(2) + "배");
    }
    if (dy !== null && dy !== undefined) {
      if (dy >= 3) score += 8; else if (dy >= 1.5) score += 4; else if (dy <= 0.3) score -= 2;
      bits.push("배당 " + dy.toFixed(2) + "%");
    }
    score = clamp(score, 12, 94);
    var tone = score >= 62 ? "저평가" : (score >= 45 ? "적정" : "고평가");
    return [Math.round(score), bits.join(" · ") + " — " + tone + " 구간"];
  }

  function scoreMomentum(ret30, ret90, price, ma60) {
    var score = 50, parts = [];
    if (ret30 !== null && ret30 !== undefined) { score += clamp(ret30 * 2.0, -26, 26); parts.push("30일 " + pctStr(ret30)); }
    if (ret90 !== null && ret90 !== undefined) { score += clamp(ret90 * 0.7, -14, 14); parts.push("90일 " + pctStr(ret90)); }
    if (price !== null && price !== undefined && ma60) score += (price >= ma60 ? 5 : -5);
    score = clamp(score, 10, 95);
    if (price !== null && price !== undefined && ma60) parts.push("60일선 " + (price >= ma60 ? "위" : "아래"));
    var tone = score >= 62 ? "모멘텀 강함" : (score >= 45 ? "완만" : "약함");
    return [Math.round(score), (parts.length ? parts.join(" · ") : "가격 이력 부족") + " — " + tone];
  }

  function scoreTrend(price, ma5, ma20, ma60, rsi) {
    var score = 50;
    if (ma20 && price) score += (price >= ma20 ? 8 : -8);
    if (ma60 && price) score += (price >= ma60 ? 8 : -8);
    if (ma5 && ma20) score += (ma5 >= ma20 ? 6 : -6);
    if (ma20 && ma60) score += (ma20 >= ma60 ? 5 : -5);
    if (rsi !== null && rsi !== undefined) {
      if (rsi >= 45 && rsi <= 65) score += 6;
      else if (rsi > 65 && rsi <= 75) score += 2;
      else if (rsi > 75) score -= 9;
      else if (rsi >= 30 && rsi < 45) score -= 3;
      else score -= 6;
    }
    score = clamp(score, 8, 95);
    var arrange = (ma5 && ma20 && ma60 && ma5 >= ma20 && ma20 >= ma60) ? "정배열"
      : ((ma5 && ma20 && ma60 && ma5 < ma20 && ma20 < ma60) ? "역배열" : "혼조");
    var rsiTxt = (rsi !== null && rsi !== undefined) ? "RSI " + rsi.toFixed(0) : "RSI —";
    return [Math.round(score), arrange + " · " + rsiTxt + " — 추세 " + (score >= 60 ? "우위" : (score >= 42 ? "중립" : "열위"))];
  }

  function scoreRisk(vol, drawdown, volRatio) {
    var score = 50, bits = [];
    if (vol !== null && vol !== undefined) {
      if (vol < 20) score += 30; else if (vol < 30) score += 20; else if (vol < 45) score += 6;
      else if (vol < 60) score -= 10; else score -= 24;
      bits.push("변동성 " + vol.toFixed(0) + "%");
    }
    if (drawdown !== null && drawdown !== undefined) {
      if (drawdown > -8) score += 8; else if (drawdown > -18) score += 2;
      else if (drawdown < -35) score -= 12; else if (drawdown < -25) score -= 6;
      bits.push("고점 대비 " + drawdown.toFixed(1) + "%");
    }
    if (volRatio !== null && volRatio !== undefined && volRatio >= 2.0) { score -= 6; bits.push("거래량 " + volRatio.toFixed(1) + "배 급증"); }
    score = clamp(score, 10, 95);
    var tone = score >= 65 ? "안정" : (score >= 45 ? "보통" : "변동 큼");
    return [Math.round(score), (bits.length ? bits.join(" · ") : "위험 지표 부족") + " — " + tone];
  }

  function scoreNews(news) {
    if (!news || !news.length) return [50, "최근 뉴스가 없어 중립"];
    var pos = 0, neg = 0;
    news.forEach(function (n) {
      var t = (n.title || "").toLowerCase();
      if (POS_WORDS.some(function (w) { return t.indexOf(w.toLowerCase()) >= 0; })) pos++;
      if (NEG_WORDS.some(function (w) { return t.indexOf(w.toLowerCase()) >= 0; })) neg++;
    });
    var score = clamp(50 + (pos - neg) * 9, 15, 90);
    var tone = score >= 60 ? "우호적" : (score >= 42 ? "중립" : "경계");
    return [Math.round(score), "최근 " + news.length + "건 중 호재 " + pos + " · 악재 " + neg + " — " + tone];
  }

  function verdictFrom(score) {
    if (score >= 72) return ["적극매수", "strongbuy"];
    if (score >= 60) return ["매수", "buy"];
    if (score >= 45) return ["관망", "hold"];
    if (score >= 33) return ["주의", "caution"];
    return ["매도", "sell"];
  }

  function riskLevel(vol, drawdown) {
    if ((vol !== null && vol > 52) || (drawdown !== null && drawdown < -32)) return "높음";
    if ((vol !== null && vol > 32) || (drawdown !== null && drawdown < -18)) return "보통";
    return "낮음";
  }

  function oneLiner(label, name, ret30, ma20, price, rsi) {
    var bits = [];
    if (ret30 !== null && ret30 !== undefined) bits.push("30일 " + pctStr(ret30));
    if (price && ma20) bits.push("20일선 " + (price >= ma20 ? "위" : "아래"));
    if (rsi !== null && rsi !== undefined) bits.push("RSI " + rsi.toFixed(0));
    var tail = {
      "적극매수": "추세·모멘텀이 함께 살아 있어 비중 확대 쪽",
      "매수": "완만한 우위, 분할 접근이 무난",
      "관망": "방향이 아직 한쪽으로 기울지 않음",
      "주의": "약세 신호가 우세, 추격 매수는 신중",
      "매도": "추세 훼손, 리스크 관리가 우선"
    }[label] || "";
    return bits.join(" · ") + " — " + tail;
  }

  function asOfDate(ts, offsetSec) {
    var d = new Date((ts + (offsetSec || 0)) * 1000);
    return d.getUTCFullYear() + "-" + pad2(d.getUTCMonth() + 1) + "-" + pad2(d.getUTCDate());
  }

  /* fund 는 마지막 백엔드 스냅샷의 재무(없으면 시세만) — 정적 모드에서도 표시 유지 */
  function buildItem(symbol, res, kind, prev) {
    var meta = res.meta || {};
    var bars = barsOf(res);
    if (!bars.length) throw mkErr("nofdata", "시세 데이터 없음");

    var price = meta.regularMarketPrice || bars[bars.length - 1].c;
    var lastBar = bars[bars.length - 1];
    var pct = meta.regularMarketChangePercent;
    var change, changePct;
    if (pct !== null && pct !== undefined) {
      changePct = Number(pct);
      change = changePct !== -100 ? price - price / (1 + changePct / 100) : 0;
    } else {
      var prevC = bars.length >= 2 ? bars[bars.length - 2].c : lastBar.c;
      change = price - prevC;
      changePct = prevC ? (change / prevC) * 100 : 0;
    }

    var closes = bars.map(function (b) { return b.c; });
    if (Math.abs(closes[closes.length - 1] - price) > 1e-9) closes.push(price);

    var ma5 = closes.length >= 5 ? mean(closes.slice(-5)) : null;
    var ma20 = closes.length >= 20 ? mean(closes.slice(-20)) : null;
    var ma60 = closes.length >= 60 ? mean(closes.slice(-60)) : null;
    var rsi = rsi14(closes);
    var vol = volatility(closes);

    var lastTs = lastBar.t;
    var cutoff30 = lastTs - 30 * 86400;
    var bars30 = bars.filter(function (b) { return b.t >= cutoff30; });
    if (!bars30.length) bars30 = bars.slice(-21);
    var base30 = bars30.length ? bars30[0].c : null;
    var ret30 = base30 ? (price / base30 - 1) * 100 : null;
    var highs30 = bars30.filter(function (b) { return b.h; }).map(function (b) { return b.h; });
    var lows30 = bars30.filter(function (b) { return b.l; }).map(function (b) { return b.l; });
    var high30 = highs30.length ? Math.max.apply(null, highs30) : Math.max.apply(null, bars30.map(function (b) { return b.c; }));
    var low30 = lows30.length ? Math.min.apply(null, lows30) : Math.min.apply(null, bars30.map(function (b) { return b.c; }));

    var cutoff90 = lastTs - 90 * 86400;
    var bars90 = bars.filter(function (b) { return b.t >= cutoff90; });
    if (!bars90.length) bars90 = bars;
    var base90 = bars90.length ? bars90[0].c : null;
    var ret90 = base90 ? (price / base90 - 1) * 100 : null;

    var vols = bars.filter(function (b) { return b.v; }).map(function (b) { return b.v; });
    var lastVol = lastBar.v || null;
    var avgVol20 = vols.length > 5 ? mean(vols.slice(-21, -1)) : mean(vols);
    var volRatio = (lastVol && avgVol20) ? lastVol / avgVol20 : null;

    var highs1y = bars.filter(function (b) { return b.h; }).map(function (b) { return b.h; });
    var lows1y = bars.filter(function (b) { return b.l; }).map(function (b) { return b.l; });
    var high52 = highs1y.length ? Math.max.apply(null, highs1y) : Math.max.apply(null, closes);
    var low52 = lows1y.length ? Math.min.apply(null, lows1y) : Math.min.apply(null, closes);

    var fund = {};
    if (prev && prev.fundamentals) {
      for (var k in prev.fundamentals) {
        if (Object.prototype.hasOwnProperty.call(prev.fundamentals, k)) fund[k] = prev.fundamentals[k];
      }
    }
    var news = (prev && prev.news) ? prev.news : [];

    if (kind !== "index") {
      if (fund.high52) high52 = Math.max(high52, fund.high52);
      if (fund.low52) low52 = Math.min(low52, fund.low52);
    }
    if (!high52 || high52 <= 0) high52 = Math.max.apply(null, closes);
    if (!low52 || low52 <= 0) low52 = Math.min.apply(null, closes);
    var drawdown = high52 ? (price / high52 - 1) * 100 : null;

    var gmtoffset = meta.gmtoffset || 0;
    var asOf = asOfDate(lastTs, gmtoffset);

    var name, ticker, market;
    if (kind === "index") {
      var im = INDEX_META[symbol] || [meta.shortName || symbol, symbol];
      name = im[0]; ticker = im[1]; market = "INDEX";
    } else {
      name = NAME_KO[symbol] || fund.name || meta.shortName || meta.longName || symbol;
      if (/\.KS$/.test(symbol)) { ticker = symbol.split(".")[0]; market = "KRX"; }
      else if (/\.KQ$/.test(symbol)) { ticker = symbol.split(".")[0]; market = "KOSDAQ"; }
      else { ticker = symbol; market = EXCHANGE_LABEL[meta.exchangeName || ""] || "US"; }
    }

    var dayOpen = fund.open || lastBar.o;
    var dayHigh = fund.high || lastBar.h;
    var dayLow = fund.low || lastBar.l;
    var dayVol = fund.volume || lastVol;
    if (!dayOpen || dayOpen <= 0) dayOpen = lastBar.o;
    if (!dayHigh || dayHigh <= 0) dayHigh = lastBar.h;
    if (!dayLow || dayLow <= 0) dayLow = lastBar.l;

    var sparkSrc = closes.slice(-31, -1).concat([price]);
    var spark60Src = closes.slice(-61, -1).concat([price]);

    var item = {
      symbol: symbol,
      kind: kind,
      name: name,
      ticker: ticker,
      market: market,
      currency: meta.currency || "USD",
      price: rd(price, 3),
      change: rd(change, 3),
      changePct: rd(changePct, 2),
      open: rd(dayOpen, 3),
      high: rd(dayHigh, 3),
      low: rd(dayLow, 3),
      volume: dayVol,
      high52: rd(high52, 3),
      low52: rd(low52, 3),
      ma5: rd(ma5, 3),
      ma20: rd(ma20, 3),
      ma60: rd(ma60, 3),
      rsi14: rd(rsi, 1),
      volatility: rd(vol, 1),
      volRatio: rd(volRatio, 2),
      avgVol20: rd(avgVol20, 0),
      drawdown: rd(drawdown, 2),
      ret30: rd(ret30, 2),
      ret90: rd(ret90, 2),
      high30: rd(high30, 3),
      low30: rd(low30, 3),
      spark: sparkSrc.map(function (c) { return rd(c, 3); }),
      spark60: spark60Src.map(function (c) { return rd(c, 3); }),
      asOf: asOf,
      updatedAt: new Date().toISOString()
    };

    if (kind === "index") return item;

    var vs = scoreValue(fund), ms = scoreMomentum(ret30, ret90, price, ma60),
      ts = scoreTrend(price, ma5, ma20, ma60, rsi), rs = scoreRisk(vol, drawdown, volRatio),
      ns = scoreNews(news);

    var agents = [
      { key: "value", name: "가치 투자자", role: "ai-hedge-fund · Buffett/Graham", score: vs[0], note: vs[1] },
      { key: "momentum", name: "성장·모멘텀", role: "ai-hedge-fund · Lynch/Druckenmiller", score: ms[0], note: ms[1] },
      { key: "trend", name: "기술적 추세", role: "daily_stock_analysis · MA/RSI", score: ts[0], note: ts[1] },
      { key: "risk", name: "리스크 관리", role: "ai-hedge-fund · Risk Manager", score: rs[0], note: rs[1] },
      { key: "news", name: "뉴스 심리", role: "last30days · 최근 30일 헤드라인", score: ns[0], note: ns[1] }
    ];
    agents.forEach(function (a) {
      a.signal = a.score >= 62 ? "매수" : (a.score <= 38 ? "매도" : "중립");
    });

    var weights = { value: 0.22, momentum: 0.26, trend: 0.27, risk: 0.15, news: 0.10 };
    var composite = 0;
    agents.forEach(function (a) { composite += a.score * weights[a.key]; });
    var spread = pstdev(agents.map(function (a) { return a.score; }));
    var confidence = clamp(Math.round(45 + Math.abs(composite - 50) * 0.85 + (12 - Math.min(12, spread))), 40, 96);
    var vl = verdictFrom(composite);
    var label = vl[0], code = vl[1];

    var bulls = [], bears = [];
    if (ret30 !== null && ret30 !== undefined) (ret30 > 0 ? bulls : bears).push("최근 30일 " + pctStr(ret30));
    if (price && ma20) {
      (price >= ma20 ? bulls : bears).push("가격이 20일선 " + (price >= ma20 ? "위" : "아래") + " (" + ((price / ma20 - 1) * 100 >= 0 ? "+" : "") + ((price / ma20 - 1) * 100).toFixed(1) + "%)");
    }
    if (ma5 && ma20 && ma60) {
      if (ma5 >= ma20 && ma20 >= ma60) bulls.push("5·20·60일선 정배열");
      else if (ma5 < ma20 && ma20 < ma60) bears.push("5·20·60일선 역배열");
    }
    if (rsi !== null && rsi !== undefined) {
      if (rsi >= 70) bears.push("RSI " + rsi.toFixed(0) + " — 단기 과열");
      else if (rsi <= 30) bulls.push("RSI " + rsi.toFixed(0) + " — 과매도 반등 여지");
      else bulls.push("RSI " + rsi.toFixed(0) + " — 과열 없는 흐름");
    }
    if (fund.per && fund.per > 0) {
      if (fund.per <= 12) bulls.push("PER " + fund.per.toFixed(1) + "배 — 이익 대비 낮은 평가");
      else if (fund.per >= 30) bears.push("PER " + fund.per.toFixed(1) + "배 — 높은 밸류에이션");
    }
    if (fund.pbr && fund.pbr <= 1) bulls.push("PBR " + fund.pbr.toFixed(2) + "배 — 자산가치 이하");
    if (vol !== null && vol >= 45) bears.push("변동성 " + vol.toFixed(0) + "% — 가격 흔들림 큼");
    if (drawdown !== null && drawdown <= -20) bears.push("52주 고점 대비 " + drawdown.toFixed(1) + "%");
    if (volRatio !== null && volRatio >= 1.8) bulls.push("거래량 20일 평균의 " + volRatio.toFixed(1) + "배");
    if (!bulls.length) bulls.push("뚜렷한 강세 신호 없음 — 관망 구간");
    if (!bears.length) bears.push("뚜렷한 약세 신호 없음 — 추세 유지");

    var support = (ma20 && price && price >= ma20) ? ma20 : low30;
    var resistance = (high30 && price && price < high30) ? high30 : high52;
    var stopCands = [];
    if (ma60) stopCands.push(ma60);
    if (low30) stopCands.push(low30);
    var stop = stopCands.length ? Math.min.apply(null, stopCands) : low30;
    if (stop) stop = stop * 0.98;

    var checklist = [
      { label: "가격이 20일선 위", ok: !!(price && ma20 && price >= ma20) },
      { label: "RSI 70 이하 (과열 아님)", ok: !!(rsi === null || rsi === undefined || rsi <= 70) },
      { label: "거래량 20일 평균 0.8배 이상", ok: !!(volRatio === null || volRatio === undefined || volRatio >= 0.8) },
      { label: "변동성 45% 이하", ok: !!(vol === null || vol === undefined || vol <= 45) }
    ];

    var fundOut = {};
    for (var kk in fund) {
      if (Object.prototype.hasOwnProperty.call(fund, kk) && fund[kk] !== null && fund[kk] !== undefined) fundOut[kk] = fund[kk];
    }
    if (!fundOut.source) fundOut.source = "시세만 (정적 모드) — 재무는 백엔드 업데이트 시";

    item.verdict = {
      label: label,
      code: code,
      score: Math.round(composite * 10) / 10,
      confidence: confidence,
      risk: riskLevel(vol, drawdown),
      summary: oneLiner(label, name, ret30, ma20, price, rsi),
      bulls: bulls.slice(0, 4),
      bears: bears.slice(0, 4)
    };
    item.agents = agents;
    item.fundamentals = fundOut;
    item.news = news;
    item.range = { support: rd(support, 3), resistance: rd(resistance, 3), stop: rd(stop, 3) };
    item.checklist = checklist;
    return item;
  }

  function emptyItem(symbol, kind) {
    var name, ticker, market;
    if (kind === "index") {
      var im = INDEX_META[symbol] || [symbol, symbol];
      name = im[0]; ticker = im[1]; market = "INDEX";
    } else {
      name = NAME_KO[symbol] || symbol;
      ticker = symbol.split(".")[0];
      market = /\.KS$/.test(symbol) ? "KRX" : (/\.KQ$/.test(symbol) ? "KOSDAQ" : "US");
    }
    return {
      symbol: symbol, kind: kind, name: name, ticker: ticker, market: market,
      currency: market === "KRX" || market === "KOSDAQ" || market === "INDEX" ? "KRW" : "USD",
      price: null, change: null, changePct: null, signal: "na", signalLabel: "대기",
      summary: "시세를 아직 받지 못했습니다.", spark: [], spark60: [], asOf: null
    };
  }

  function recalcSummary() {
    if (!DATA) return;
    var counts = { strongbuy: 0, buy: 0, hold: 0, caution: 0, sell: 0 };
    (DATA.items || []).forEach(function (it) {
      var v = (it.verdict || {}).code;
      if (counts[v] !== undefined) counts[v]++;
    });
    DATA.summary = {
      count: (DATA.items || []).length,
      buy: counts.strongbuy + counts.buy,
      hold: counts.hold,
      caution: counts.caution + counts.sell
    };
  }

  function composePayload(built, prevPayload, updatedAt) {
    var prevMap = {};
    var all = ((prevPayload && prevPayload.items) || []).concat((prevPayload && prevPayload.indices) || []);
    all.forEach(function (it) { if (it && it.symbol) prevMap[it.symbol] = it; });

    var watch = ((prevPayload && prevPayload.items) || []).map(function (it) { return it.symbol; });
    var items = watch.map(function (s) { return built[s] || prevMap[s] || emptyItem(s, "stock"); });
    var indices = INDEX_SYMBOLS.map(function (s) { return built[s] || prevMap[s] || emptyItem(s, "index"); });

    var payload = {
      updatedAt: updatedAt || new Date().toISOString(),
      indices: indices,
      items: items,
      summary: { count: 0, buy: 0, hold: 0, caution: 0 }
    };
    var tmp = DATA;
    DATA = payload;
    recalcSummary();
    var summary = payload.summary;
    DATA = tmp;
    payload.summary = summary;
    return payload;
  }

  /* 정적 모드: 관심종목 + 지수 전부 새로 받아 계산 */
  function refreshStatic() {
    var syms = INDEX_SYMBOLS.concat(watchSyms());
    var prevMap = {};
    ((DATA && DATA.items) || []).concat((DATA && DATA.indices) || []).forEach(function (it) {
      if (it && it.symbol) prevMap[it.symbol] = it;
    });
    var built = {}, failed = [];
    var okCount = 0, failCount = 0, aborted = false;

    return mapLimit(syms, 4, function (sym) {
      if (aborted) { failed.push({ symbol: sym, error: "skipped" }); return null; }
      var kind = isIndexSym(sym) ? "index" : "stock";
      return fetchChart(sym)
        .then(function (res) {
          okCount++;
          built[sym] = buildItem(sym, res, kind, prevMap[sym]);
          return null;
        })
        .catch(function (e) {
          failCount++;
          failed.push({ symbol: sym, error: (e && e.kind) || "error" });
          /* 프록시가 전부 죽은 상황에서 12종목 × 타임아웃을 반복하지 않도록 회로 차단 */
          if (okCount === 0 && failCount >= 2) aborted = true;
          return null;
        });
    }).then(function () {
      var payload = composePayload(built, DATA, new Date().toISOString());
      payload.failed = failed;
      return payload;
    });
  }

  function loadBackend() {
    return fetchJSON(apiURL("api/load"), { method: "GET" }, 60000);
  }
  function refreshBackend() {
    return fetchJSON(apiURL("api/refresh"), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }, 60000);
  }

  /* ============================== 렌더링 ============================== */
  function renderTape() {
    var html = (DATA.indices || []).map(function (it) {
      var c = cls(it.changePct);
      return '<div class="tick">'
        + '<span class="n">' + esc(it.name) + "</span>"
        + '<span class="v">' + priceText(it, it.price) + "</span>"
        + '<span class="c ' + c + '">' + arrow(it.changePct) + " " + pctText(it.changePct) + "</span>"
        + "</div>";
    }).join("");
    $("tape").innerHTML = html || '<div class="tick"><span class="n">시세 없음</span></div>';
  }

  function renderSummary() {
    var s = DATA.summary || { count: 0, buy: 0, hold: 0, caution: 0 };
    $("wcount").textContent = String(s.count || 0).padStart(2, "0");
    $("summaryChips").innerHTML =
      '<span class="chip buy">매수<b>' + (s.buy || 0) + "</b></span>" +
      '<span class="chip hold">관망<b>' + (s.hold || 0) + "</b></span>" +
      '<span class="chip caution">주의<b>' + (s.caution || 0) + "</b></span>";
    $("stamp").textContent = DATA.updatedAt ? (hhmm(DATA.updatedAt) + " 기준") : "업데이트 필요";
    var stale = DATA.updatedAt && (Date.now() - new Date(DATA.updatedAt).getTime() > 6 * 3600 * 1000);
    $("stamp").style.color = stale ? "var(--amber)" : "";
    if (stale) $("stamp").textContent += " · 오래됨";
  }

  function cardHTML(it, i) {
    if (!it || it.price === null || it.price === undefined) {
      return '<div class="card" data-v="hold"><div class="r1"><span class="mkt">' + esc(it ? it.market : "") + "</span>"
        + '<span class="nm">' + esc(it ? it.name : "알 수 없음") + "</span></div>"
        + '<div class="r2"><span class="px" style="color:var(--dim)">대기</span></div>'
        + '<div class="r3"><span class="trendtag">시세 없음 · 업데이트</span></div></div>';
    }
    var v = it.verdict || {};
    var c = cls(it.changePct);
    var color = it.changePct > 0 ? "var(--up)" : (it.changePct < 0 ? "var(--down)" : "var(--muted)");
    var trend = (it.ma5 && it.ma20 && it.ma60)
      ? (it.ma5 >= it.ma20 && it.ma20 >= it.ma60 ? "정배열" : (it.ma5 < it.ma20 && it.ma20 < it.ma60 ? "역배열" : "혼조"))
      : "—";
    return '<button class="card" data-sym="' + esc(it.symbol) + '" data-v="' + esc(v.code || "hold") + '" aria-label="' + esc(it.name) + ' 상세">'
      + '<div class="r1"><span class="mkt">' + esc(it.market) + "</span>"
      + '<span class="tk">' + esc(it.ticker) + "</span>"
      + '<span class="nm">' + esc(it.name) + "</span></div>"
      + '<div class="r2"><span class="px">' + priceText(it, it.price) + '<span class="cur">' + esc(curSym(it)) + "</span></span>"
      + '<span class="side"><span class="chg ' + c + '">' + arrow(it.changePct) + " " + pctText(it.changePct) + "</span>"
      + '<span class="d30">30D <b class="' + cls(it.ret30) + '">' + pctText(it.ret30, 1) + "</b></span></span></div>"
      + sparkSVG(it.spark, color)
      + '<div class="r3">'
      + '<span class="badge ' + esc(v.code || "hold") + '"><i></i>' + esc(v.label || "—") + (v.score != null ? " " + Math.round(v.score) : "") + "</span>"
      + '<span class="trendtag">' + trend + "</span>"
      + '<span class="conf">신뢰 ' + (v.confidence != null ? v.confidence : "—") + "%</span>"
      + "</div></button>";
  }

  function renderCards() {
    var items = DATA.items || [];
    var html = items.map(cardHTML).join("");
    html += '<button class="card add" id="addCard"><span class="plus">＋</span><span class="t">종목 추가</span><span class="s">6자리 코드 / 미국 티커</span></button>';
    $("cards").innerHTML = html;
  }

  function render() {
    renderTape();
    renderSummary();
    renderCards();
    if (CUR) renderSheet();
  }

  function renderAll() {
    if (!DATA) return;
    render();
  }

  /* ------------------------------ 시트 ------------------------------ */
  function openSheet(sym) {
    CUR = sym; TAB = 0; CONFIRM = false;
    $("scrim").classList.add("on");
    $("sheet").classList.add("on");
    $("sheet").setAttribute("aria-hidden", "false");
    document.body.classList.add("locked");
    renderSheet();
    $("sbody").scrollTop = 0;
  }
  function closeSheet() {
    CUR = null; CONFIRM = false;
    $("scrim").classList.remove("on");
    $("sheet").classList.remove("on");
    $("sheet").setAttribute("aria-hidden", "true");
    document.body.classList.remove("locked");
  }

  function verdictColor(code) { return "var(--" + (code || "hold") + ")"; }

  function renderSheet() {
    var it = bySym(CUR);
    if (!it) return;
    var v = it.verdict || {};
    var color = verdictColor(v.code);
    var c = cls(it.changePct);

    $("shead").innerHTML =
      '<div class="srow">'
      + '<div style="min-width:0">'
      + '<div class="sname">' + esc(it.name) + "</div>"
      + '<div class="smeta">' + esc(it.market) + " · " + esc(it.ticker) + (it.asOf ? " · " + esc(it.asOf) + " 종가" : "") + "</div>"
      + "</div>"
      + '<div class="sprice"><div class="p">' + priceText(it, it.price) + "</div>"
      + '<div class="c ' + c + '">' + arrow(it.changePct) + " " + num(Math.abs(it.change || 0), it.currency === "KRW" ? 0 : 2) + " (" + pctText(it.changePct) + ")</div></div>"
      + "</div>"
      + '<button class="close" id="closeSheet" aria-label="닫기">'
      + '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 5l14 14M19 5L5 19"/></svg>'
      + "</button>";

    var tabs = [["의사결정", ""], ["에이전트", "5"], ["최근 30일", ""], ["재무·지표", ""]];
    $("stabs").innerHTML = tabs.map(function (t, i) {
      return '<button class="tab' + (i === TAB ? " on" : "") + '" data-tab="' + i + '">' + t[0] + (t[1] ? "<span>" + t[1] + "</span>" : "") + "</button>";
    }).join("");

    if (TAB === 0) $("sbody").innerHTML = tabDecision(it, v, color);
    else if (TAB === 1) $("sbody").innerHTML = tabAgents(it, v, color);
    else if (TAB === 2) $("sbody").innerHTML = tab30(it);
    else $("sbody").innerHTML = tabFund(it);

    $("closeSheet").addEventListener("click", closeSheet);
    Array.prototype.forEach.call($("stabs").querySelectorAll(".tab"), function (b) {
      b.addEventListener("click", function () { TAB = Number(b.dataset.tab); CONFIRM = false; renderSheet(); $("sbody").scrollTop = 0; });
    });
    if (TAB === 3) bindMemo(it);
    if (TAB === 3) bindRemove(it);
  }

  function tabDecision(it, v, color) {
    var score = v.score == null ? 50 : v.score;
    var conf = v.confidence == null ? 0 : v.confidence;
    var rsi = it.rsi14;
    var ma = [["MA5", it.ma5], ["MA20", it.ma20], ["MA60", it.ma60]].map(function (r) {
      var diff = (it.price && r[1]) ? (it.price / r[1] - 1) * 100 : null;
      return '<div class="row"><span class="k">' + r[0] + "</span>"
        + '<span class="v">' + priceText(it, r[1]) + "</span>"
        + '<span class="v ' + cls(diff) + '" style="margin-left:10px">' + (diff == null ? "—" : pctText(diff, 1)) + "</span></div>";
    }).join("");

    return '<div class="hero" style="color:' + color + '">'
      + '<div><div class="verdict"><i></i>' + esc(v.label || "—") + "</div>"
      + '<div class="sub">통합 점수 ' + (v.score == null ? "—" : v.score.toFixed(1)) + " / 100 · 리스크 " + esc(v.risk || "—") + "</div></div>"
      + '<div class="score"><div class="v">' + conf + '<span style="font-size:11px">%</span></div><div class="k">신뢰도</div></div>'
      + "</div>"
      + '<div class="meter"><i style="width:' + Math.max(2, Math.min(100, score)) + "%;background:" + color + '"></i></div>'
      + '<p class="oneliner">' + esc(v.summary || "") + "</p>"

      + '<div class="sechead">BULL vs BEAR</div>'
      + '<div class="cols">'
      + '<div class="colbox bull"><h4>▲ 강세 근거</h4><ul>' + (v.bulls || []).map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ul></div>"
      + '<div class="colbox bear"><h4>▼ 약세 근거</h4><ul>' + (v.bears || []).map(function (x) { return "<li>" + esc(x) + "</li>"; }).join("") + "</ul></div>"
      + "</div>"

      + '<div class="sechead">TECHNICALS · daily_stock_analysis</div>'
      + '<div class="rows">'
      + ma
      + '<div class="row"><span class="k">RSI(14)</span>'
      + '<span class="rsi"><i style="left:' + (rsi == null ? 50 : Math.max(0, Math.min(100, rsi))) + '%"></i></span>'
      + '<span class="v">' + (rsi == null ? "—" : rsi.toFixed(1)) + "</span></div>"
      + '<div class="row"><span class="k">변동성(연)</span><span class="x">최근 20일</span><span class="v">' + (it.volatility == null ? "—" : it.volatility.toFixed(0) + "%") + "</span></div>"
      + '<div class="row"><span class="k">거래량</span><span class="x">20일 평균</span><span class="v">' + (it.volRatio == null ? "—" : it.volRatio.toFixed(2) + "배") + "</span></div>"
      + "</div>"

      + '<div class="sechead">참고 구간</div>'
      + '<div class="rangebox">'
      + '<div><div class="k">지지</div><div class="v">' + priceText(it, (it.range || {}).support) + "</div></div>"
      + '<div><div class="k">저항</div><div class="v">' + priceText(it, (it.range || {}).resistance) + "</div></div>"
      + '<div><div class="k">손절 참고</div><div class="v">' + priceText(it, (it.range || {}).stop) + "</div></div>"
      + "</div>"

      + '<div class="sechead">체크리스트</div>'
      + '<div class="check">' + (it.checklist || []).map(function (ch) {
        return '<div class="c ' + (ch.ok ? "ok" : "no") + '"><span class="m">' + (ch.ok ? "✓" : "✕") + "</span><span>" + esc(ch.label) + "</span></div>";
      }).join("") + "</div>";
  }

  function tabAgents(it, v, color) {
    var list = (it.agents || []).map(function (a) {
      var ac = a.score >= 62 ? "var(--up)" : (a.score <= 38 ? "var(--down)" : "var(--muted)");
      var sc = a.signal === "매수" ? "b" : (a.signal === "매도" ? "s" : "");
      return '<div class="agent">'
        + '<div class="top"><span class="n">' + esc(a.name) + '</span><span class="role">' + esc(a.role) + "</span>"
        + '<span class="sg ' + sc + '">' + esc(a.signal) + "</span>"
        + '<span class="s" style="color:' + ac + '">' + a.score + "</span></div>"
        + '<div class="abar"><i style="width:' + Math.round(a.score) + "%;background:" + ac + '"></i></div>'
        + '<div class="note">' + esc(a.note) + "</div>"
        + "</div>";
    }).join("");

    var agree = (it.agents || []).filter(function (a) {
      return (v.code === "buy" || v.code === "strongbuy") ? a.score >= 50
        : (v.code === "sell" || v.code === "caution") ? a.score < 50 : Math.abs(a.score - 50) < 12;
    }).length;

    return '<div class="consensus">'
      + '<div class="t">AGENT CONSENSUS · ai-hedge-fund</div>'
      + '<div class="v">5개 페르소나 중 <b>' + agree + "명</b>이 <b>" + esc(v.label || "") + "</b> 쪽에 가까운 판단을 냈습니다. "
      + "가치·모멘텀·추세·리스크·뉴스를 각각 0~100으로 평가한 뒤 가중 평균해 하나의 결론으로 모읍니다.</div>"
      + "</div>"
      + '<div class="sechead">PERSONA SCORECARD</div>'
      + '<div class="agents">' + list + "</div>"
      + '<p class="disc mono" style="border:0;padding-top:14px;margin-top:10px">가중치 · 가치 22% / 모멘텀 26% / 추세 27% / 리스크 15% / 뉴스 10%</p>';
  }

  function tab30(it) {
    var color = it.changePct > 0 ? "var(--up)" : (it.changePct < 0 ? "var(--down)" : "var(--muted)");
    var chColor = (it.ret30 || 0) > 0 ? "var(--up)" : (it.ret30 < 0 ? "var(--down)" : "var(--muted)");
    var lo = it.low30, hi = it.high30, px = it.price;
    var pos = (lo != null && hi != null && hi > lo && px != null) ? Math.max(0, Math.min(100, (px - lo) / (hi - lo) * 100)) : 50;
    var recent = it.volume, avg = it.avgVol20;
    var vmax = Math.max(recent || 0, avg || 0) || 1;

    return '<div class="big"><div class="v" style="color:' + chColor + '">' + pctText(it.ret30, 1) + "</div>"
      + '<div class="k">최근 30일 수익률 · last30days</div></div>'
      + '<div style="margin-top:4px;font-size:11px;color:var(--muted)">90일 <b class="mono ' + cls(it.ret90) + '">' + pctText(it.ret90, 1) + '</b> · 52주 고점 대비 <b class="mono ' + cls(it.drawdown) + '">' + (it.drawdown == null ? "—" : it.drawdown.toFixed(1) + "%") + "</b></div>"

      + '<div class="sechead">60거래일 가격</div>'
      + bigChart(it.spark60, color)
      + '<div class="axis"><span>' + priceText(it, (it.spark60 || [])[0]) + "</span><span>현재 " + priceText(it, px) + "</span></div>"

      + '<div class="sechead">30일 고가 · 저가</div>'
      + '<div class="rng"><div class="fill" style="width:' + pos + '%"></div><div class="mk" style="left:calc(' + pos + '% - 1px)"></div></div>'
      + '<div class="rnglbl"><span>저가 ' + priceText(it, lo) + "</span><span>현재 " + priceText(it, px) + "</span><span>고가 " + priceText(it, hi) + "</span></div>"

      + '<div class="sechead">거래량</div>'
      + '<div class="volbars">'
      + '<div class="volbar"><span class="k">최근</span><span class="track"><i style="width:' + Math.max(3, (recent || 0) / vmax * 100) + '%"></i></span><span class="n">' + volText(recent) + "</span></div>"
      + '<div class="volbar"><span class="k">20일 평균</span><span class="track"><i style="width:' + Math.max(3, (avg || 0) / vmax * 100) + '%;opacity:.5"></i></span><span class="n">' + volText(avg) + "</span></div>"
      + '<div class="volbar"><span class="k">배율</span><span style="font-family:var(--mono);font-size:10px;color:var(--muted)">최근 / 평균</span><span class="n">' + (it.volRatio ? it.volRatio.toFixed(2) + "배" : "—") + "</span></div>"
      + "</div>"

      + '<div class="sechead">최근 뉴스 · 촉매</div>'
      + ((it.news && it.news.length)
        ? '<div class="news">' + it.news.map(function (n, i) {
          return '<a href="' + esc(n.url) + '" target="_blank" rel="noreferrer noopener">'
            + '<span class="idx">' + String(i + 1).padStart(2, "0") + "</span>"
            + '<span class="tx"><span class="ti">' + esc(n.title) + "</span>"
            + '<span class="mt"><em>' + esc(n.publisher) + "</em> · " + esc(ago(n.time)) + "</span></span></a>";
        }).join("") + "</div>"
        : '<p style="font-size:11.5px;color:var(--dim)">최근 뉴스를 받지 못했습니다.</p>');
  }

  function tabFund(it) {
    var f = it.fundamentals || {};
    var cells = [
      ["시가", priceText(it, it.open)],
      ["고가", priceText(it, it.high)],
      ["저가", priceText(it, it.low)],
      ["거래량", volText(it.volume)],
      ["52주 최고", priceText(it, it.high52)],
      ["52주 최저", priceText(it, it.low52)],
      ["시가총액", capText(it)],
      ["PER", f.per != null ? f.per.toFixed(2) + "배" : "—"],
      ["PBR", f.pbr != null ? f.pbr.toFixed(2) + "배" : "—"],
      ["EPS", f.eps != null ? num(f.eps, 0) : "—"],
      ["배당수익률", f.divYield != null ? f.divYield.toFixed(2) + "%" : "—"],
      ["베타", f.beta != null ? f.beta.toFixed(2) : "—"]
    ];
    if (f.forwardPer != null) cells.push(["추정 PER", f.forwardPer.toFixed(2) + "배"]);
    if (f.roe != null) cells.push(["ROE", f.roe.toFixed(1) + "%"]);
    if (f.revGrowth != null) cells.push(["매출 성장", f.revGrowth.toFixed(1) + "%"]);
    if (f.profitMargin != null) cells.push(["순이익률", f.profitMargin.toFixed(1) + "%"]);
    if (f.foreignRate) cells.push(["외인 소진율", f.foreignRate]);
    if (f.avgVolume) cells.push(["평균 거래량", volText(f.avgVolume)]);

    var grid = cells.map(function (c) {
      return '<div class="fcell"><div class="k">' + esc(c[0]) + '</div><div class="v">' + esc(c[1]) + "</div></div>";
    }).join("");

    return '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
      + '<span class="src">' + esc(f.source || "데이터 없음") + "</span>"
      + '<span style="font-size:10.5px;color:var(--dim)">' + esc(it.symbol) + " · " + esc(it.currency) + "</span></div>"
      + '<div class="fgrid">' + grid + "</div>"
      + '<div class="memo"><div class="mh"><span class="sechead" style="margin:0;flex:none">MEMO</span><span class="saved" id="memoSaved">저장됨</span></div>'
      + '<textarea id="memo" placeholder="이 종목에 대한 내 메모 — 매수 이유, 목표가, 체크할 일"></textarea></div>'
      + '<div id="removeWrap"><button class="danger" id="removeBtn">관심종목에서 빼기</button></div>';
  }

  function bindMemo(it) {
    var ta = $("memo");
    if (!ta) return;
    var key = "memo:" + it.symbol;
    try { ta.value = localStorage.getItem(key) || ""; } catch (e) {}
    var timer = null, saved = $("memoSaved");
    ta.addEventListener("input", function () {
      clearTimeout(timer);
      timer = setTimeout(function () {
        try {
          localStorage.setItem(key, ta.value);
          if (saved) { saved.classList.add("on"); setTimeout(function () { saved.classList.remove("on"); }, 1400); }
        } catch (e) {}
      }, 400);
    });
  }

  function bindRemove(it) {
    var btn = $("removeBtn");
    if (!btn) return;
    btn.addEventListener("click", function () {
      if (CONFIRM) return;
      CONFIRM = true;
      $("removeWrap").innerHTML = '<div class="confirm">' + esc(it.name) + "을(를) 관심종목에서 뺄까요? 저장된 메모는 남습니다."
        + '<div class="btns"><button id="rmCancel">취소</button><button class="yes" id="rmYes">빼기</button></div></div>';
      $("rmCancel").addEventListener("click", function () { CONFIRM = false; renderSheet(); });
      $("rmYes").addEventListener("click", function () { doRemove(it); });
    });
  }

  function doRemove(it) {
    if (MODE === "backend") {
      fetchJSON(apiURL("api/watchlist/remove"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ symbol: it.symbol })
      }, 20000).then(function (d) {
        if (d && d.items) { DATA = d; closeSheet(); render(); toast(it.name + " 삭제됨"); }
        else toast("삭제하지 못했습니다", true);
      }).catch(function () { toast("네트워크 오류", true); });
      return;
    }
    /* 정적 모드 */
    DATA.items = (DATA.items || []).filter(function (x) { return x.symbol !== it.symbol; });
    recalcSummary();
    saveSnapshot(DATA);
    closeSheet();
    render();
    toast(it.name + " 삭제됨");
  }

  /* ------------------------------ 종목 추가 ------------------------------ */
  function openAdd() {
    ADDING = true;
    $("scrim").classList.add("on");
    $("sheet").classList.add("on");
    $("sheet").setAttribute("aria-hidden", "false");
    document.body.classList.add("locked");
    $("shead").innerHTML = '<div class="srow"><div><div class="sname">종목 추가</div>'
      + '<div class="smeta">WATCHLIST</div></div>'
      + '<button class="close" id="closeSheet" aria-label="닫기"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 5l14 14M19 5L5 19"/></svg></button></div>';
    $("stabs").innerHTML = "";
    $("sbody").innerHTML = '<div class="addform">'
      + '<label for="q">종목 코드 / 티커</label>'
      + '<input id="q" inputmode="text" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="예: 035720, 000660, MSFT">'
      + '<div class="hint">한국 종목은 6자리 코드(코스피·코스닥 자동 확인), 미국 종목은 티커를 입력하세요.<br>추가하면 시세·재무·뉴스·에이전트 분석을 바로 계산합니다.</div>'
      + '<div class="err" id="addErr"></div>'
      + '<button class="go" id="addGo">관심종목에 추가</button></div>';
    $("closeSheet").addEventListener("click", closeAdd);
    $("addGo").addEventListener("click", submitAdd);
    $("q").addEventListener("keydown", function (e) { if (e.key === "Enter") submitAdd(); });
    setTimeout(function () { var q = $("q"); if (q) q.focus(); }, 250);
  }
  function closeAdd() {
    ADDING = false;
    $("scrim").classList.remove("on");
    $("sheet").classList.remove("on");
    $("sheet").setAttribute("aria-hidden", "true");
    document.body.classList.remove("locked");
  }

  function normalizeQuery(raw) {
    var q = String(raw || "").trim().toUpperCase().replace(/ /g, "");
    if (!q) throw new Error("종목 코드를 입력해 주세요.");
    if (/^\d{6}$/.test(q)) return [q + ".KS", q + ".KQ"];
    if (/^\d{6}\.(KS|KQ)$/.test(q)) return [q];
    if (/^[A-Z][A-Z0-9.\-]{0,9}$/.test(q)) return [q];
    throw new Error("6자리 종목 코드(예: 035720) 또는 미국 티커(예: MSFT)를 입력해 주세요.");
  }

  function submitAdd() {
    var q = ($("q").value || "").trim();
    if (!q) { $("addErr").textContent = "종목 코드나 티커를 입력해 주세요."; return; }
    var btn = $("addGo");
    btn.disabled = true; btn.textContent = "확인 중…"; $("addErr").textContent = "";

    if (MODE === "backend") {
      fetchJSON(apiURL("api/watchlist/add"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: q })
      }, 45000).then(function (d) {
        if (d && d.items) {
          DATA = d; closeAdd(); render();
          var added = d.added ? bySym(d.added) : null;
          toast((added ? added.name : q) + " 추가됨");
        } else { resetAddBtn(btn); $("addErr").textContent = (d && d.error) || "종목을 찾지 못했습니다."; }
      }).catch(function (e) {
        resetAddBtn(btn);
        if (e && e.kind === "http") $("addErr").textContent = "이미 관심종목에 있거나 추가할 수 없는 종목입니다.";
        else $("addErr").textContent = "네트워크 오류가 났습니다. 다시 시도해 주세요.";
      });
      return;
    }
    staticAdd(q, btn);
  }

  function resetAddBtn(btn) {
    if (!btn) btn = $("addGo");
    if (!btn) return;
    btn.disabled = false; btn.textContent = "관심종목에 추가";
  }

  function staticAdd(q, btn) {
    var cands;
    try { cands = normalizeQuery(q); }
    catch (e) { resetAddBtn(btn); $("addErr").textContent = e.message; return; }

    var have = watchSyms();
    for (var i = 0; i < cands.length; i++) {
      if (have.indexOf(cands[i]) >= 0) {
        resetAddBtn(btn);
        $("addErr").textContent = cands[i] + "은(는) 이미 관심종목에 있습니다.";
        return;
      }
    }

    var idx = 0, netFail = false;

    function commit(item) {
      DATA.items = (DATA.items || []).concat([item]);
      recalcSummary();
      saveSnapshot(DATA);
      closeAdd();
      render();
      toast(item.name + " 추가됨");
    }

    function tryNext() {
      if (idx >= cands.length) {
        if (netFail) {
          var pend = emptyItem(cands[0], "stock");
          commit(pend);
          toast("추가됨 · 시세는 업데이트 때 받아옵니다");
        } else {
          resetAddBtn(btn);
          $("addErr").textContent = "종목을 찾지 못했습니다. 코드나 티커를 확인해 주세요.";
        }
        return;
      }
      var sym = cands[idx++];
      fetchChart(sym).then(function (res) {
        commit(buildItem(sym, res, "stock", null));
      }).catch(function (e) {
        if (!e || e.kind === "notfound") { tryNext(); return; }
        netFail = true;
        tryNext();
      });
    }
    tryNext();
  }

  /* ------------------------------ 업데이트 ------------------------------ */
  function setBusy(on) {
    var b = $("refreshBtn");
    if (!b) return;
    b.classList.toggle("busy", on);
    var lbl = b.querySelector(".lbl");
    if (lbl) lbl.textContent = on ? "업데이트 중" : "업데이트";
    b.disabled = on;
  }

  function refresh(opts) {
    opts = opts || {};
    var b = $("refreshBtn");
    if (!opts.auto && b && b.disabled) return;
    setBusy(true);
    var started = Date.now();
    var job = (MODE === "backend") ? refreshBackend() : refreshStatic();

    job.then(function (d) {
      if (d && d.items) {
        DATA = d;
        saveSnapshot(d);
        render();
        var fail = (d.failed || []).length;
        var total = (d.items || []).length + (d.indices || []).length;
        var secs = ((Date.now() - started) / 1000).toFixed(1);
        if (opts.auto) { if (fail) return; }
        if (fail && fail >= total) toast(MODE === "static" ? "시세를 받지 못했습니다 — 저장된 캐시를 보여줍니다" : "업데이트에 실패했습니다 — 이전 데이터 유지", true);
        else if (fail) toast((d.items.length + "종목 중 " + fail + "개 실패 · 이전 데이터 유지"), true);
        else toast((MODE === "static" ? "업데이트 완료 · 기기에 저장됨 · " : "업데이트 완료 · ") + timeKST(d.updatedAt) + " KST · " + secs + "초");
      } else {
        toast("업데이트에 실패했습니다", true);
      }
    }).catch(function () {
      if (opts.auto) return;
      toast(MODE === "backend" ? "네트워크 오류 — 이전 데이터를 보여줍니다"
        : "시세를 받지 못했습니다 — 저장된 캐시를 보여줍니다", true);
    }).then(function () { setBusy(false); });
  }

  /* ------------------------------ toast ------------------------------ */
  var toastTimer = null;
  function toast(msg, bad) {
    $("toastText").textContent = msg;
    $("toast").classList.toggle("bad", !!bad);
    $("toast").classList.add("on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { $("toast").classList.remove("on"); }, 2600);
  }

  /* ------------------------------ 시계 ------------------------------ */
  function tickClock() {
    var now = new Date();
    var parts = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }).formatToParts(now);
    var o = {};
    parts.forEach(function (p) { o[p.type] = p.value; });
    $("clock").textContent = o.hour + ":" + o.minute + ":" + o.second;

    var wd = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", weekday: "short" }).format(now);
    var mins = Number(o.hour) * 60 + Number(o.minute);
    var open = ["Mon", "Tue", "Wed", "Thu", "Fri"].indexOf(wd) >= 0 && mins >= 540 && mins < 930;
    $("mktDot").classList.toggle("closed", !open);
    $("mktState").textContent = "KRX " + (open ? "장중" : "마감");
  }

  /* ------------------------------ 모드 배지 ------------------------------ */
  function setMode(m) {
    MODE = m;
    var el = $("modeBadge");
    if (!el) return;
    el.setAttribute("data-mode", m);
    if (m === "backend") {
      el.textContent = "실시간 백엔드 연결됨";
      el.title = "Flask 백엔드(/api)와 연결됨 — 서버가 받아 계산한 스냅샷을 씁니다.";
    } else if (m === "static") {
      el.textContent = "정적 PWA 모드 · 캐시/로컬 저장";
      el.title = "백엔드 없이 동작 — 관심종목·메모·마지막 스냅샷은 이 기기에 저장되고, 업데이트는 공개 시세(야후 파이낸스)를 브라우저에서 직접 받아 계산합니다.";
    } else {
      el.textContent = "연결 확인 중";
      el.title = "";
    }
  }

  /* ------------------------------ 설치 ------------------------------ */
  var installEvent = null;
  function setupInstall() {
    window.addEventListener("beforeinstallprompt", function (e) {
      e.preventDefault();
      installEvent = e;
      var chip = $("installChip");
      if (chip) chip.hidden = false;
    });
    window.addEventListener("appinstalled", function () {
      installEvent = null;
      var chip = $("installChip");
      if (chip) chip.hidden = true;
      toast("홈 화면에 설치되었습니다");
    });
    var chip = $("installChip");
    if (chip) {
      chip.addEventListener("click", function () {
        if (installEvent && installEvent.prompt) {
          installEvent.prompt();
          installEvent = null;
          chip.hidden = true;
        } else {
          toast("브라우저 메뉴 → 홈 화면에 추가");
        }
      });
    }
  }

  function registerSW() {
    if (!("serviceWorker" in navigator)) return;
    var proto = location.protocol;
    if (proto !== "http:" && proto !== "https:") return; /* file:// 에서는 건너뜀 */
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("./sw.js").catch(function () {
        /* 등록 실패해도 앱은 그대로 동작 */
      });
    });
  }

  /* ------------------------------ 바인딩 ------------------------------ */
  function bind() {
    $("refreshBtn").addEventListener("click", function () { refresh(); });
    $("scrim").addEventListener("click", function () { ADDING ? closeAdd() : closeSheet(); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") { ADDING ? closeAdd() : closeSheet(); }
    });
    document.addEventListener("click", function (e) {
      var add = e.target.closest && e.target.closest("#addCard");
      if (add) { openAdd(); return; }
      var card = e.target.closest && e.target.closest(".card[data-sym]");
      if (card) { openSheet(card.dataset.sym); }
    });
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "visible") return;
      if (MODE !== "backend" || !DATA) return;
      fetchJSON(apiURL("api/load"), { method: "GET" }, 8000).then(function (d) {
        if (d && d.items && d.updatedAt && d.updatedAt !== DATA.updatedAt) { DATA = d; saveSnapshot(d); render(); }
      }).catch(function () {});
    });
    setupInstall();
  }

  /* ------------------------------ 부팅 ------------------------------ */
  function seedData() {
    var s = window.SEED_DATA;
    if (s && s.items) return s;
    return null;
  }

  function boot() {
    tickClock();
    setInterval(tickClock, 1000);
    bind();
    registerSW();

    DATA = seedData();

    /* 1) 즉시 그릴 수 있는 화면(시드 또는 로컬 캐시) 먼저 */
    var cached = readSnapshot();
    if (cached && (!DATA || tsOf(cached) > tsOf(DATA))) DATA = cached;
    if (DATA) {
      render();
      var stale = DATA.updatedAt && (Date.now() - new Date(DATA.updatedAt).getTime() > 6 * 3600 * 1000);
      if (!DATA.items || !DATA.items.length) toast("관심종목이 비었습니다 — 종목을 추가해 보세요");
      else if (stale) { /* 오래된 스냅샷임은 stamp 에 표시됨 */ }
    } else {
      $("cards").innerHTML = '<div class="empty"><b>데이터를 불러오는 중</b><span class="mono" style="font-size:10.5px">Yahoo Finance · 네이버 금융</span></div>';
    }

    /* 2) 백엔드가 있으면 서버 데이터로, 없으면 정적 모드 */
    probeBackend().then(function (info) {
      setMode("backend");
      if (info && info.snapshots === 0) toast("서버가 첫 데이터를 받아오는 중 · 수십 초 걸릴 수 있어요");
      return loadBackend().then(function (d) {
        if (d && d.items && d.items.length) { DATA = d; saveSnapshot(d); render(); }
      }, function () {
        /* 백엔드는 살아 있지만 첫 계산이 오래 걸리는 경우 — 모드는 백엔드로 유지 */
        if (!DATA) toast("서버 데이터를 아직 받지 못했습니다 — 업데이트를 눌러 주세요", true);
      });
    }, function () {
      setMode("static");
      /* 같은 사이트에 snapshot.json 이 있으면 그걸 우선 (GitHub Pages + 정기 갱신용) */
      return loadStaticSnapshot().then(function (snap) {
        if (!DATA || tsOf(snap) > tsOf(DATA)) {
          DATA = snap;
          saveSnapshot(snap);
          render();
        }
      }).catch(function () {}).then(function () {
        if (DATA) {
          saveSnapshot(DATA);
          var age = Date.now() - tsOf(DATA);
          if (navigator.onLine !== false && age > 6 * 3600 * 1000) refresh({ auto: true });
        } else {
          /* 시드도 캐시도 없음 — 한 번 받아 본다 */
          refresh();
        }
      });
    }).then(function () {
      /* ?refresh=1 : 홈 화면 바로가기에서 바로 업데이트 */
      try {
        if (/[?&]refresh=1/.test(location.search)) refresh();
      } catch (e) {}
    });
  }

  /* 테스트/디버깅용 (데이터 계층 단위 검증) */
  window.StockInternals = {
    buildItem: buildItem, barsOf: barsOf, rsi14: rsi14, volatility: volatility,
    scoreValue: scoreValue, scoreMomentum: scoreMomentum, scoreTrend: scoreTrend,
    scoreRisk: scoreRisk, scoreNews: scoreNews, verdictFrom: verdictFrom,
    normalizeQuery: normalizeQuery, indexMeta: INDEX_META, nameKo: NAME_KO,
    refreshStatic: refreshStatic, composePayload: composePayload,
    fetchChart: fetchChart, fetchJSON: fetchJSON,
    getData: function () { return DATA; },
    setData: function (d) { DATA = d; },
    setMode: setMode, net: NET
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
