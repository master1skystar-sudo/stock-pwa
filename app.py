"""[Stock] 통합 주식 분석 터미널 — 백엔드 + PWA 정적 서버.

Yahoo Finance 차트 API(1년 일봉)를 기본 데이터로 삼고,
한국 종목의 재무 지표는 네이버 금융 모바일 API, 미국 종목의 재무 지표는
Yahoo quoteSummary, 뉴스는 한국=네이버 뉴스 / 미국=Yahoo 검색 뉴스를 쓴다.

계산된 스냅샷(기술적 지표, 30일 성과, 에이전트 점수, 뉴스, 재무)은
SQLite(stock_terminal.db)에 저장하고 /api/load 는 저장된 값만 돌려준다.
새 데이터는 /api/refresh 가 병렬로 받아온다.

같은 폴더의 PWA(index.html, app.js, sw.js, manifest.json, icons/)를 그대로 서빙하므로
`python app.py` 하나로 "백엔드 연결 모드"의 풀스택 PWA 가 된다.

    pip install -r requirements.txt
    python app.py                 # http://127.0.0.1:5000
    HOST=0.0.0.0 PORT=8000 python app.py
"""

import json
import math
import os
import re
import sqlite3
import statistics
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone

import requests
from flask import Flask, jsonify, request, send_from_directory

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
APP_VERSION = "2.0.0-pwa"

app = Flask(__name__, static_folder=BASE_DIR, static_url_path="")
app.json.ensure_ascii = False
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0

DATA_DIR = os.environ.get("DATA_DIR") or BASE_DIR
DB_PATH = os.path.join(DATA_DIR, "stock_terminal.db")

KST = timezone(timedelta(hours=9))

UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
    "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
)

INDEX_META = {
    "^KS11": ("코스피", "KOSPI"),
    "^KQ11": ("코스닥", "KOSDAQ"),
    "^GSPC": ("S&P 500", "SPX"),
    "^IXIC": ("나스닥", "IXIC"),
    "KRW=X": ("원/달러", "USD/KRW"),
}
INDEX_SYMBOLS = list(INDEX_META)

DEFAULT_WATCHLIST = [
    "005930.KS",  # 삼성전자
    "000660.KS",  # SK하이닉스
    "035420.KS",  # NAVER
    "035720.KS",  # 카카오
    "NVDA",
    "AAPL",
    "TSLA",
]

NAME_KO = {
    "005930.KS": "삼성전자",
    "000660.KS": "SK하이닉스",
    "035420.KS": "NAVER",
    "035720.KS": "카카오",
    "005380.KS": "현대차",
    "051910.KS": "LG화학",
    "207940.KS": "삼성바이오로직스",
    "373220.KS": "LG에너지솔루션",
    "006400.KS": "삼성SDI",
    "068270.KS": "셀트리온",
    "005490.KS": "POSCO홀딩스",
    "012330.KS": "현대모비스",
    "035250.KQ": "강원랜드",
    "293490.KQ": "카카오게임즈",
    "NVDA": "엔비디아",
    "AAPL": "애플",
    "TSLA": "테슬라",
    "MSFT": "마이크로소프트",
    "GOOGL": "구글",
    "AMZN": "아마존",
    "META": "메타",
    "SPY": "S&P500 ETF",
    "QQQ": "나스닥100 ETF",
}

EXCHANGE_LABEL = {
    "NMS": "NASDAQ",
    "NGM": "NASDAQ",
    "NCM": "NASDAQ",
    "NYQ": "NYSE",
    "PCX": "NYSE Arca",
    "ASE": "AMEX",
    "KSC": "KRX",
    "KOE": "KOSDAQ",
    "KSE": "KRX",
    "CCY": "FX",
}

POS_WORDS = [
    "호실적", "사상 최대", "최고치", "목표가 상향", "수주", "흑자", "성장",
    "상승", "급등", "매수", "개선", "돌파", "신고가", "수혜", "기대", "훈풍",
    "beat", "surge", "record", "upgrade", "rally", "growth", "profit", "buy",
]
NEG_WORDS = [
    "우려", "하락", "급락", "적자", "목표가 하향", "리콜", "소송", "조사",
    "부진", "악화", "손실", "경고", "위기", "매도", "규제", "차익",
    "miss", "plunge", "downgrade", "lawsuit", "probe", "loss", "warning", "sell",
]


# ---------------------------------------------------------------- storage


def db():
    con = sqlite3.connect(DB_PATH, timeout=8)
    con.row_factory = sqlite3.Row
    return con


def init_db():
    con = db()
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS watchlist (
            symbol TEXT PRIMARY KEY,
            ord INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS snapshots (
            symbol TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            fetched_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS fundamentals (
            symbol TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            fetched_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS news (
            symbol TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            fetched_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT
        );
        """
    )
    seeded = con.execute("SELECT value FROM meta WHERE key='seeded'").fetchone()
    if not seeded:
        for i, sym in enumerate(DEFAULT_WATCHLIST, start=1):
            con.execute(
                "INSERT OR IGNORE INTO watchlist(symbol, ord) VALUES(?, ?)", (sym, i)
            )
        con.execute("INSERT OR REPLACE INTO meta(key, value) VALUES('seeded', '1')")
    con.commit()
    con.close()


def get_meta(key, default=None):
    con = db()
    row = con.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    con.close()
    return row["value"] if row else default


def set_meta(key, value):
    con = db()
    con.execute(
        "INSERT INTO meta(key, value) VALUES(?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, value),
    )
    con.commit()
    con.close()


def watch_symbols():
    con = db()
    rows = con.execute("SELECT symbol FROM watchlist ORDER BY ord").fetchall()
    con.close()
    return [r["symbol"] for r in rows]


def cache_row(table, symbol, ttl_seconds):
    con = db()
    row = con.execute(
        "SELECT payload, fetched_at FROM %s WHERE symbol=?" % table, (symbol,)
    ).fetchone()
    con.close()
    if not row:
        return None
    try:
        stamp = datetime.fromisoformat(row["fetched_at"])
    except Exception:
        return None
    if (datetime.now(KST) - stamp).total_seconds() > ttl_seconds:
        return None
    try:
        return json.loads(row["payload"])
    except Exception:
        return None


def cache_put(table, symbol, payload):
    con = db()
    con.execute(
        "INSERT INTO %s(symbol, payload, fetched_at) VALUES(?, ?, ?) "
        "ON CONFLICT(symbol) DO UPDATE SET payload=excluded.payload, "
        "fetched_at=excluded.fetched_at" % table,
        (symbol, json.dumps(payload, ensure_ascii=False), kst_now()),
    )
    con.commit()
    con.close()


def kst_now():
    return datetime.now(KST).isoformat(timespec="seconds")


# ---------------------------------------------------------------- helpers


def _round(v, nd=4):
    if v is None:
        return None
    try:
        f = float(v)
        if math.isnan(f) or math.isinf(f):
            return None
        return round(f, nd)
    except (TypeError, ValueError):
        return None


def _mean(values):
    vals = [v for v in values if v is not None]
    if not vals:
        return None
    return sum(vals) / len(vals)


def _clamp(v, lo, hi):
    return max(lo, min(hi, v))


def _pct_str(v, nd=1):
    return f"{v:+.{nd}f}%"


def _fmt_krw_short(v):
    if v is None:
        return None
    if v >= 1e12:
        return f"{v / 1e12:.1f}조"
    if v >= 1e8:
        return f"{v / 1e8:.0f}억"
    return f"{v:,.0f}"


def _parse_num(text):
    """'5.73배' '3.16%' '31,809원' '1,066조 3,612억' 에서 숫자만 뽑는다."""
    if text is None:
        return None
    if isinstance(text, (int, float)):
        return float(text)
    s = str(text)
    if "조" in s or "억" in s:
        total = 0.0
        jo = re.search(r"([\d,\.]+)\s*조", s)
        eok = re.search(r"([\d,\.]+)\s*억", s)
        if jo:
            total += float(jo.group(1).replace(",", "")) * 1e12
        if eok:
            total += float(eok.group(1).replace(",", "")) * 1e8
        return total or None
    m = re.search(r"-?\d[\d,]*\.?\d*", s)
    if not m:
        return None
    try:
        return float(m.group(0).replace(",", ""))
    except ValueError:
        return None


# ---------------------------------------------------------------- yahoo


def yahoo_chart(symbol, timeout=3.5):
    err = "요청 실패"
    for host in ("query1", "query2"):
        url = (
            f"https://{host}.finance.yahoo.com/v8/finance/chart/"
            f"{requests.utils.quote(symbol, safe='')}?range=1y&interval=1d"
        )
        try:
            resp = requests.get(
                url,
                headers={"User-Agent": UA, "Accept": "application/json"},
                timeout=timeout,
            )
            if resp.status_code != 200:
                err = f"HTTP {resp.status_code}"
                continue
            result = (resp.json().get("chart") or {}).get("result") or []
            if not result:
                err = "결과 없음"
                continue
            return result[0]
        except requests.RequestException as exc:
            err = type(exc).__name__
    raise RuntimeError(err)


def yahoo_auth(force=False):
    """quoteSummary 용 쿠키·crumb. 6시간 캐시."""
    crumb = get_meta("yahoo_crumb")
    cookie = get_meta("yahoo_cookie")
    stamp = get_meta("yahoo_auth_at")
    if crumb and cookie and stamp and not force:
        try:
            age = (datetime.now(KST) - datetime.fromisoformat(stamp)).total_seconds()
            if age < 6 * 3600:
                return crumb, cookie
        except Exception:
            pass
    try:
        s = requests.Session()
        s.headers.update({"User-Agent": UA})
        try:
            s.get("https://fc.yahoo.com", timeout=2.5)
        except requests.RequestException:
            pass
        r = s.get(
            "https://query1.finance.yahoo.com/v1/test/getcrumb", timeout=2.5
        )
        new_crumb = (r.text or "").strip()
        if not new_crumb or len(new_crumb) > 32:
            return crumb, cookie
        new_cookie = "; ".join(f"{k}={v}" for k, v in s.cookies.items())
        set_meta("yahoo_crumb", new_crumb)
        set_meta("yahoo_cookie", new_cookie)
        set_meta("yahoo_auth_at", kst_now())
        return new_crumb, new_cookie
    except requests.RequestException:
        return crumb, cookie


def yahoo_quote_summary(symbol):
    modules = "summaryDetail,defaultKeyStatistics,financialData,price"
    for attempt in (0, 1):
        crumb, cookie = yahoo_auth(force=bool(attempt))
        if not crumb:
            return {}
        url = (
            f"https://query1.finance.yahoo.com/v10/finance/quoteSummary/"
            f"{requests.utils.quote(symbol, safe='')}?modules={modules}&crumb={crumb}"
        )
        try:
            resp = requests.get(
                url,
                headers={"User-Agent": UA, "Cookie": cookie or ""},
                timeout=3.0,
            )
            if resp.status_code == 401 and attempt == 0:
                continue
            if resp.status_code != 200:
                return {}
            res = ((resp.json().get("quoteSummary") or {}).get("result") or [{}])[0]
            return res or {}
        except (requests.RequestException, ValueError):
            return {}
    return {}


def _raw(block, key):
    v = (block or {}).get(key)
    if isinstance(v, dict):
        return v.get("raw")
    return v


# ---------------------------------------------------------------- fundamentals


def fundamentals_kr(symbol):
    """네이버 금융 모바일 API — PER/PBR/배당/시총/52주/당일 OHLC."""
    code = symbol.split(".")[0]
    headers = {"User-Agent": MOBILE_UA, "Accept": "application/json"}
    out = {"source": "네이버 금융", "currency": "KRW"}
    try:
        r = requests.get(
            f"https://m.stock.naver.com/api/stock/{code}/integration",
            headers=headers,
            timeout=2.5,
        )
        if r.status_code == 200:
            data = r.json()
            out["name"] = data.get("stockName")
            infos = {i.get("code"): i.get("value") for i in data.get("totalInfos") or []}
            out["per"] = _parse_num(infos.get("per"))
            out["pbr"] = _parse_num(infos.get("pbr"))
            out["eps"] = _parse_num(infos.get("eps"))
            out["divYield"] = _parse_num(infos.get("dividendYieldRatio"))
            out["high52"] = _parse_num(infos.get("highPriceOf52Weeks"))
            out["low52"] = _parse_num(infos.get("lowPriceOf52Weeks"))
            out["marketCap"] = _parse_num(infos.get("marketValue"))
            out["marketCapText"] = infos.get("marketValue")
            out["foreignRate"] = infos.get("foreignRate")
            out["open"] = _parse_num(infos.get("openPrice"))
            out["high"] = _parse_num(infos.get("highPrice"))
            out["low"] = _parse_num(infos.get("lowPrice"))
            out["volume"] = _parse_num(infos.get("accumulatedTradingVolume"))
            out["valueText"] = infos.get("accumulatedTradingValue")
    except (requests.RequestException, ValueError):
        pass
    try:
        r = requests.get(
            f"https://m.stock.naver.com/api/stock/{code}/basic",
            headers=headers,
            timeout=2.0,
        )
        if r.status_code == 200:
            b = r.json()
            out["name"] = out.get("name") or b.get("stockName")
            out["marketStatus"] = b.get("marketStatus")
            if out.get("open") is None:
                out["open"] = _parse_num(b.get("openPrice"))
                out["high"] = _parse_num(b.get("highPrice"))
                out["low"] = _parse_num(b.get("lowPrice"))
                out["volume"] = _parse_num(b.get("accumulatedTradingVolume"))
    except (requests.RequestException, ValueError):
        pass
    return out if len(out) > 2 else {}


def fundamentals_us(symbol):
    res = yahoo_quote_summary(symbol)
    if not res:
        return {}
    sd = res.get("summaryDetail") or {}
    ks = res.get("defaultKeyStatistics") or {}
    fd = res.get("financialData") or {}
    pr = res.get("price") or {}
    dy = _raw(sd, "dividendYield")
    return {
        "source": "Yahoo Finance",
        "currency": pr.get("currency") or "USD",
        "name": pr.get("longName") or pr.get("shortName"),
        "per": _round(_raw(sd, "trailingPE"), 2),
        "forwardPer": _round(_raw(sd, "forwardPE"), 2),
        "pbr": _round(_raw(ks, "priceToBook"), 2),
        "eps": _round(_raw(ks, "trailingEps"), 2),
        "divYield": _round(dy * 100, 2) if isinstance(dy, (int, float)) else None,
        "marketCap": _raw(pr, "marketCap") or _raw(sd, "marketCap"),
        "beta": _round(_raw(sd, "beta"), 2),
        "high52": _round(_raw(sd, "fiftyTwoWeekHigh"), 2),
        "low52": _round(_raw(sd, "fiftyTwoWeekLow"), 2),
        "avgVolume": _raw(sd, "averageVolume"),
        "roe": _round((_raw(fd, "returnOnEquity") or 0) * 100, 1) if _raw(fd, "returnOnEquity") is not None else None,
        "revGrowth": _round((_raw(fd, "revenueGrowth") or 0) * 100, 1) if _raw(fd, "revenueGrowth") is not None else None,
        "profitMargin": _round((_raw(fd, "profitMargins") or 0) * 100, 1) if _raw(fd, "profitMargins") is not None else None,
        "marketState": pr.get("marketState"),
    }


def get_fundamentals(symbol, force=False):
    ttl = 6 * 3600
    if not force:
        cached = cache_row("fundamentals", symbol, ttl)
        if cached is not None:
            return cached
    try:
        data = fundamentals_kr(symbol) if symbol.endswith((".KS", ".KQ")) else fundamentals_us(symbol)
    except Exception:
        data = {}
    if data:
        cache_put("fundamentals", symbol, data)
        return data
    return cache_row("fundamentals", symbol, 30 * 24 * 3600) or {}


# ---------------------------------------------------------------- news


def news_kr(symbol, name):
    code = symbol.split(".")[0]
    items = []
    try:
        r = requests.get(
            f"https://m.stock.naver.com/api/news/stock/{code}?pageSize=8&page=1",
            headers={"User-Agent": MOBILE_UA, "Accept": "application/json"},
            timeout=2.5,
        )
        if r.status_code == 200:
            for group in r.json() or []:
                for it in group.get("items") or []:
                    dt = it.get("datetime") or ""
                    iso = None
                    if len(dt) >= 12:
                        iso = f"{dt[0:4]}-{dt[4:6]}-{dt[6:8]}T{dt[8:10]}:{dt[10:12]}:00+09:00"
                    items.append(
                        {
                            "title": (it.get("title") or "").strip(),
                            "publisher": it.get("officeName") or "네이버 뉴스",
                            "time": iso,
                            "url": it.get("mobileNewsUrl") or "",
                        }
                    )
    except (requests.RequestException, ValueError):
        pass
    if not items and name:
        items = news_google(name)
    return items[:6]


def news_google(query):
    items = []
    try:
        r = requests.get(
            "https://news.google.com/rss/search",
            params={"q": query, "hl": "ko", "gl": "KR", "ceid": "KR:ko"},
            headers={"User-Agent": UA},
            timeout=2.5,
        )
        if r.status_code == 200:
            text = r.text
            for raw in re.findall(r"<item>(.*?)</item>", text, re.S)[:6]:
                title = re.search(r"<title>(?:<!\[CDATA\[)?(.*?)(?:\]\]>)?</title>", raw, re.S)
                link = re.search(r"<link>(.*?)</link>", raw, re.S)
                pub = re.search(r"<pubDate>(.*?)</pubDate>", raw, re.S)
                src = re.search(r"<source[^>]*>(.*?)</source>", raw, re.S)
                if not title:
                    continue
                items.append(
                    {
                        "title": title.group(1).strip(),
                        "publisher": (src.group(1).strip() if src else "Google 뉴스"),
                        "time": _rfc822_to_iso(pub.group(1)) if pub else None,
                        "url": link.group(1).strip() if link else "",
                    }
                )
    except (requests.RequestException, ValueError):
        pass
    return items


def _rfc822_to_iso(text):
    try:
        from email.utils import parsedate_to_datetime

        dt = parsedate_to_datetime(text.strip())
        return dt.astimezone(KST).isoformat(timespec="seconds")
    except Exception:
        return None


def news_us(symbol, name):
    items = []
    try:
        r = requests.get(
            "https://query1.finance.yahoo.com/v1/finance/search",
            params={"q": symbol, "newsCount": 8, "quotesCount": 0},
            headers={"User-Agent": UA, "Accept": "application/json"},
            timeout=2.5,
        )
        if r.status_code == 200:
            for n in r.json().get("news") or []:
                ts = n.get("providerPublishTime")
                iso = (
                    datetime.fromtimestamp(ts, KST).isoformat(timespec="seconds")
                    if ts
                    else None
                )
                items.append(
                    {
                        "title": (n.get("title") or "").strip(),
                        "publisher": n.get("publisher") or "Yahoo Finance",
                        "time": iso,
                        "url": n.get("link") or "",
                        "tickers": n.get("relatedTickers") or [],
                    }
                )
    except (requests.RequestException, ValueError):
        pass
    related = [
        i for i in items
        if symbol in (i.get("tickers") or [])
        or (name and name.split()[0].lower() in (i.get("title") or "").lower())
    ]
    chosen = related if len(related) >= 3 else items
    return [{k: v for k, v in i.items() if k != "tickers"} for i in chosen[:6]]


def get_news(symbol, name, force=False):
    if not force:
        cached = cache_row("news", symbol, 30 * 60)
        if cached is not None:
            return cached
    try:
        data = news_kr(symbol, name) if symbol.endswith((".KS", ".KQ")) else news_us(symbol, name)
    except Exception:
        data = []
    if data:
        cache_put("news", symbol, data)
        return data
    return cache_row("news", symbol, 7 * 24 * 3600) or []


# ---------------------------------------------------------------- analysis


def bars_of(res):
    stamps = res.get("timestamp") or []
    q = ((res.get("indicators") or {}).get("quote") or [{}])[0]
    closes = q.get("close") or []
    opens = q.get("open") or []
    highs = q.get("high") or []
    lows = q.get("low") or []
    vols = q.get("volume") or []

    def at(arr, i):
        return arr[i] if i < len(arr) else None

    out = []
    for i, ts in enumerate(stamps):
        c = at(closes, i)
        if c is None or c <= 0:
            continue
        out.append(
            {
                "t": ts,
                "o": at(opens, i),
                "h": at(highs, i),
                "l": at(lows, i),
                "v": at(vols, i),
                "c": c,
            }
        )
    return out


def rsi14(closes, period=14):
    if len(closes) < period + 1:
        return None
    gains, losses = [], []
    for i in range(1, len(closes)):
        d = closes[i] - closes[i - 1]
        gains.append(max(d, 0.0))
        losses.append(max(-d, 0.0))
    avg_g = _mean(gains[:period])
    avg_l = _mean(losses[:period])
    for i in range(period, len(gains)):
        avg_g = (avg_g * (period - 1) + gains[i]) / period
        avg_l = (avg_l * (period - 1) + losses[i]) / period
    if avg_l is None or avg_g is None:
        return None
    if avg_l == 0:
        return 100.0
    rs = avg_g / avg_l
    return 100 - 100 / (1 + rs)


def volatility(closes, window=21):
    if len(closes) < window + 1:
        return None
    rets = [
        closes[i] / closes[i - 1] - 1
        for i in range(len(closes) - window, len(closes))
        if closes[i - 1]
    ]
    if len(rets) < 5:
        return None
    try:
        return statistics.pstdev(rets) * math.sqrt(252) * 100
    except statistics.StatisticsError:
        return None


def score_value(fund):
    per = fund.get("per")
    pbr = fund.get("pbr")
    dy = fund.get("divYield")
    if per is None and pbr is None:
        return 50, "밸류에이션 데이터가 없어 중립 — 52주 위치로만 참고"
    score = 50.0
    bits = []
    if per is not None and per > 0:
        if per <= 8:
            score += 26
        elif per <= 12:
            score += 16
        elif per <= 18:
            score += 6
        elif per <= 25:
            score -= 4
        elif per <= 35:
            score -= 12
        else:
            score -= 20
        bits.append(f"PER {per:.1f}배")
    elif per is not None and per <= 0:
        score -= 14
        bits.append("PER 적자")
    if pbr is not None and pbr > 0:
        if pbr <= 1:
            score += 12
        elif pbr <= 2:
            score += 5
        elif pbr <= 4:
            score -= 4
        else:
            score -= 10
        bits.append(f"PBR {pbr:.2f}배")
    if dy is not None:
        if dy >= 3:
            score += 8
        elif dy >= 1.5:
            score += 4
        elif dy <= 0.3:
            score -= 2
        bits.append(f"배당 {dy:.2f}%")
    score = _clamp(score, 12, 94)
    tone = "저평가" if score >= 62 else ("적정" if score >= 45 else "고평가")
    return round(score), f"{' · '.join(bits)} — {tone} 구간"


def score_momentum(ret30, ret90, price, ma60):
    score = 50.0
    parts = []
    if ret30 is not None:
        score += _clamp(ret30 * 2.0, -26, 26)
        parts.append(f"30일 {_pct_str(ret30)}")
    if ret90 is not None:
        score += _clamp(ret90 * 0.7, -14, 14)
        parts.append(f"90일 {_pct_str(ret90)}")
    if price is not None and ma60:
        score += 5 if price >= ma60 else -5
    score = _clamp(score, 10, 95)
    if price is not None and ma60:
        parts.append("60일선 " + ("위" if price >= ma60 else "아래"))
    tone = "모멘텀 강함" if score >= 62 else ("완만" if score >= 45 else "약함")
    return round(score), f"{' · '.join(parts) or '가격 이력 부족'} — {tone}"


def score_trend(price, ma5, ma20, ma60, rsi):
    score = 50.0
    if ma20 and price:
        score += 8 if price >= ma20 else -8
    if ma60 and price:
        score += 8 if price >= ma60 else -8
    if ma5 and ma20:
        score += 6 if ma5 >= ma20 else -6
    if ma20 and ma60:
        score += 5 if ma20 >= ma60 else -5
    if rsi is not None:
        if 45 <= rsi <= 65:
            score += 6
        elif 65 < rsi <= 75:
            score += 2
        elif rsi > 75:
            score -= 9
        elif 30 <= rsi < 45:
            score -= 3
        else:
            score -= 6
    score = _clamp(score, 8, 95)
    arrange = "정배열" if (ma5 and ma20 and ma60 and ma5 >= ma20 >= ma60) else (
        "역배열" if (ma5 and ma20 and ma60 and ma5 < ma20 < ma60) else "혼조"
    )
    rsi_txt = f"RSI {rsi:.0f}" if rsi is not None else "RSI —"
    return round(score), f"{arrange} · {rsi_txt} — 추세 {'우위' if score >= 60 else ('중립' if score >= 42 else '열위')}"


def score_risk(vol, drawdown, vol_ratio):
    score = 50.0
    bits = []
    if vol is not None:
        if vol < 20:
            score += 30
        elif vol < 30:
            score += 20
        elif vol < 45:
            score += 6
        elif vol < 60:
            score -= 10
        else:
            score -= 24
        bits.append(f"변동성 {vol:.0f}%")
    if drawdown is not None:
        if drawdown > -8:
            score += 8
        elif drawdown > -18:
            score += 2
        elif drawdown < -35:
            score -= 12
        elif drawdown < -25:
            score -= 6
        bits.append(f"고점 대비 {drawdown:.1f}%")
    if vol_ratio is not None and vol_ratio >= 2.0:
        score -= 6
        bits.append(f"거래량 {vol_ratio:.1f}배 급증")
    score = _clamp(score, 10, 95)
    tone = "안정" if score >= 65 else ("보통" if score >= 45 else "변동 큼")
    return round(score), f"{' · '.join(bits) or '위험 지표 부족'} — {tone}"


def score_news(news):
    if not news:
        return 50, "최근 뉴스가 없어 중립"
    pos = neg = 0
    for n in news:
        t = (n.get("title") or "").lower()
        if any(w.lower() in t for w in POS_WORDS):
            pos += 1
        if any(w.lower() in t for w in NEG_WORDS):
            neg += 1
    score = _clamp(50 + (pos - neg) * 9, 15, 90)
    tone = "우호적" if score >= 60 else ("중립" if score >= 42 else "경계")
    return round(score), f"최근 {len(news)}건 중 호재 {pos} · 악재 {neg} — {tone}"


def verdict_from(score):
    if score >= 72:
        return "적극매수", "strongbuy"
    if score >= 60:
        return "매수", "buy"
    if score >= 45:
        return "관망", "hold"
    if score >= 33:
        return "주의", "caution"
    return "매도", "sell"


def risk_level(vol, drawdown):
    if (vol is not None and vol > 52) or (drawdown is not None and drawdown < -32):
        return "높음"
    if (vol is not None and vol > 32) or (drawdown is not None and drawdown < -18):
        return "보통"
    return "낮음"


def build_item(symbol, res, fund, news, kind="stock"):
    meta = res.get("meta") or {}
    bars = bars_of(res)
    if not bars:
        raise RuntimeError("시세 데이터 없음")

    price = meta.get("regularMarketPrice") or bars[-1]["c"]
    last_bar = bars[-1]

    pct = meta.get("regularMarketChangePercent")
    if pct is not None:
        change_pct = float(pct)
        change = price - price / (1 + change_pct / 100) if change_pct != -100 else 0.0
    else:
        prev = bars[-2]["c"] if len(bars) >= 2 else last_bar["c"]
        change = price - prev
        change_pct = (change / prev * 100) if prev else 0.0

    closes = [b["c"] for b in bars]
    if abs(closes[-1] - price) > 1e-9:
        closes.append(price)

    ma5 = _mean(closes[-5:]) if len(closes) >= 5 else None
    ma20 = _mean(closes[-20:]) if len(closes) >= 20 else None
    ma60 = _mean(closes[-60:]) if len(closes) >= 60 else None
    rsi = rsi14(closes)
    vol = volatility(closes)

    last_ts = bars[-1]["t"]
    cutoff30 = last_ts - 30 * 86400
    bars30 = [b for b in bars if b["t"] >= cutoff30] or bars[-21:]
    base30 = bars30[0]["c"] if bars30 else None
    ret30 = (price / base30 - 1) * 100 if base30 else None
    highs30 = [b["h"] for b in bars30 if b["h"]]
    lows30 = [b["l"] for b in bars30 if b["l"]]
    high30 = max(highs30) if highs30 else max(b["c"] for b in bars30)
    low30 = min(lows30) if lows30 else min(b["c"] for b in bars30)

    cutoff90 = last_ts - 90 * 86400
    bars90 = [b for b in bars if b["t"] >= cutoff90] or bars
    base90 = bars90[0]["c"] if bars90 else None
    ret90 = (price / base90 - 1) * 100 if base90 else None

    vols = [b["v"] for b in bars if b["v"]]
    last_vol = last_bar["v"] or None
    avg_vol20 = _mean(vols[-21:-1]) if len(vols) > 5 else _mean(vols)
    vol_ratio = (last_vol / avg_vol20) if (last_vol and avg_vol20) else None

    highs1y = [b["h"] for b in bars if b["h"]]
    lows1y = [b["l"] for b in bars if b["l"]]
    high52 = max(highs1y) if highs1y else max(closes)
    low52 = min(lows1y) if lows1y else min(closes)
    if fund.get("high52"):
        high52 = max(high52, fund["high52"]) if kind == "stock" else high52
    if fund.get("low52"):
        low52 = min(low52, fund["low52"]) if kind == "stock" else low52
    if not high52 or high52 <= 0:
        high52 = max(closes)
    if not low52 or low52 <= 0:
        low52 = min(closes)
    drawdown = (price / high52 - 1) * 100 if high52 else None

    gmtoffset = meta.get("gmtoffset") or 0
    as_of = datetime.fromtimestamp(
        last_ts, timezone(timedelta(seconds=gmtoffset))
    ).strftime("%Y-%m-%d")

    if kind == "index":
        name, ticker = INDEX_META.get(symbol, (meta.get("shortName") or symbol, symbol))
        market = "INDEX"
    else:
        name = (
            NAME_KO.get(symbol)
            or fund.get("name")
            or meta.get("shortName")
            or meta.get("longName")
            or symbol
        )
        if symbol.endswith(".KS"):
            ticker, market = symbol.split(".")[0], "KRX"
        elif symbol.endswith(".KQ"):
            ticker, market = symbol.split(".")[0], "KOSDAQ"
        else:
            ticker = symbol
            market = EXCHANGE_LABEL.get(meta.get("exchangeName") or "", "US")

    day_open = fund.get("open") or last_bar.get("o")
    day_high = fund.get("high") or last_bar.get("h")
    day_low = fund.get("low") or last_bar.get("l")
    day_vol = fund.get("volume") or last_vol
    if not day_open or day_open <= 0:
        day_open = last_bar.get("o")
    if not day_high or day_high <= 0:
        day_high = last_bar.get("h")
    if not day_low or day_low <= 0:
        day_low = last_bar.get("l")

    item = {
        "symbol": symbol,
        "kind": kind,
        "name": name,
        "ticker": ticker,
        "market": market,
        "currency": meta.get("currency") or "USD",
        "price": _round(price, 3),
        "change": _round(change, 3),
        "changePct": _round(change_pct, 2),
        "open": _round(day_open, 3),
        "high": _round(day_high, 3),
        "low": _round(day_low, 3),
        "volume": day_vol,
        "high52": _round(high52, 3),
        "low52": _round(low52, 3),
        "ma5": _round(ma5, 3),
        "ma20": _round(ma20, 3),
        "ma60": _round(ma60, 3),
        "rsi14": _round(rsi, 1),
        "volatility": _round(vol, 1),
        "volRatio": _round(vol_ratio, 2),
        "avgVol20": _round(avg_vol20, 0),
        "drawdown": _round(drawdown, 2),
        "ret30": _round(ret30, 2),
        "ret90": _round(ret90, 2),
        "high30": _round(high30, 3),
        "low30": _round(low30, 3),
        "spark": [_round(c, 3) for c in (closes[-31:-1] + [price])],
        "spark60": [_round(c, 3) for c in (closes[-61:-1] + [price])],
        "asOf": as_of,
        "updatedAt": kst_now(),
    }

    if kind == "index":
        return item

    v_score, v_note = score_value(fund)
    m_score, m_note = score_momentum(ret30, ret90, price, ma60)
    t_score, t_note = score_trend(price, ma5, ma20, ma60, rsi)
    r_score, r_note = score_risk(vol, drawdown, vol_ratio)
    n_score, n_note = score_news(news)

    agents = [
        {"key": "value", "name": "가치 투자자", "role": "ai-hedge-fund · Buffett/Graham",
         "score": v_score, "note": v_note},
        {"key": "momentum", "name": "성장·모멘텀", "role": "ai-hedge-fund · Lynch/Druckenmiller",
         "score": m_score, "note": m_note},
        {"key": "trend", "name": "기술적 추세", "role": "daily_stock_analysis · MA/RSI",
         "score": t_score, "note": t_note},
        {"key": "risk", "name": "리스크 관리", "role": "ai-hedge-fund · Risk Manager",
         "score": r_score, "note": r_note},
        {"key": "news", "name": "뉴스 심리", "role": "last30days · 최근 30일 헤드라인",
         "score": n_score, "note": n_note},
    ]
    for a in agents:
        a["signal"] = "매수" if a["score"] >= 62 else ("매도" if a["score"] <= 38 else "중립")

    weights = {"value": 0.22, "momentum": 0.26, "trend": 0.27, "risk": 0.15, "news": 0.10}
    composite = sum(a["score"] * weights[a["key"]] for a in agents)
    spread = statistics.pstdev([a["score"] for a in agents]) if len(agents) > 1 else 0
    confidence = _clamp(round(45 + abs(composite - 50) * 0.85 + (12 - min(12, spread))), 40, 96)
    label, code = verdict_from(composite)

    # 강세/약세 근거
    bulls, bears = [], []
    if ret30 is not None:
        (bulls if ret30 > 0 else bears).append(f"최근 30일 {_pct_str(ret30)}")
    if price and ma20:
        (bulls if price >= ma20 else bears).append(
            f"가격이 20일선 {'위' if price >= ma20 else '아래'} ({(price / ma20 - 1) * 100:+.1f}%)"
        )
    if ma5 and ma20 and ma60:
        if ma5 >= ma20 >= ma60:
            bulls.append("5·20·60일선 정배열")
        elif ma5 < ma20 < ma60:
            bears.append("5·20·60일선 역배열")
    if rsi is not None:
        if rsi >= 70:
            bears.append(f"RSI {rsi:.0f} — 단기 과열")
        elif rsi <= 30:
            bulls.append(f"RSI {rsi:.0f} — 과매도 반등 여지")
        else:
            bulls.append(f"RSI {rsi:.0f} — 과열 없는 흐름")
    if fund.get("per") and fund["per"] > 0:
        if fund["per"] <= 12:
            bulls.append(f"PER {fund['per']:.1f}배 — 이익 대비 낮은 평가")
        elif fund["per"] >= 30:
            bears.append(f"PER {fund['per']:.1f}배 — 높은 밸류에이션")
    if fund.get("pbr") and fund["pbr"] <= 1:
        bulls.append(f"PBR {fund['pbr']:.2f}배 — 자산가치 이하")
    if vol is not None and vol >= 45:
        bears.append(f"변동성 {vol:.0f}% — 가격 흔들림 큼")
    if drawdown is not None and drawdown <= -20:
        bears.append(f"52주 고점 대비 {drawdown:.1f}%")
    if vol_ratio is not None and vol_ratio >= 1.8:
        bulls.append(f"거래량 20일 평균의 {vol_ratio:.1f}배")
    if not bulls:
        bulls.append("뚜렷한 강세 신호 없음 — 관망 구간")
    if not bears:
        bears.append("뚜렷한 약세 신호 없음 — 추세 유지")

    support = ma20 if (ma20 and price and price >= ma20) else low30
    resistance = high30 if (high30 and price and price < high30) else high52
    stop = min(x for x in [ma60, low30] if x) if (ma60 or low30) else low30
    if stop:
        stop = stop * 0.98

    checklist = [
        {"label": "가격이 20일선 위", "ok": bool(price and ma20 and price >= ma20)},
        {"label": "RSI 70 이하 (과열 아님)", "ok": bool(rsi is None or rsi <= 70)},
        {"label": "거래량 20일 평균 0.8배 이상", "ok": bool(vol_ratio is None or vol_ratio >= 0.8)},
        {"label": "변동성 45% 이하", "ok": bool(vol is None or vol <= 45)},
    ]

    item.update(
        {
            "verdict": {
                "label": label,
                "code": code,
                "score": round(composite, 1),
                "confidence": confidence,
                "risk": risk_level(vol, drawdown),
                "summary": _one_liner(label, name, ret30, ma20, price, rsi),
                "bulls": bulls[:4],
                "bears": bears[:4],
            },
            "agents": agents,
            "fundamentals": {
                k: v for k, v in fund.items() if v is not None
            },
            "news": news,
            "range": {
                "support": _round(support, 3),
                "resistance": _round(resistance, 3),
                "stop": _round(stop, 3),
            },
            "checklist": checklist,
        }
    )
    return item


def _one_liner(label, name, ret30, ma20, price, rsi):
    bits = []
    if ret30 is not None:
        bits.append(f"30일 {_pct_str(ret30)}")
    if price and ma20:
        bits.append("20일선 " + ("위" if price >= ma20 else "아래"))
    if rsi is not None:
        bits.append(f"RSI {rsi:.0f}")
    tail = {
        "적극매수": "추세·모멘텀이 함께 살아 있어 비중 확대 쪽",
        "매수": "완만한 우위, 분할 접근이 무난",
        "관망": "방향이 아직 한쪽으로 기울지 않음",
        "주의": "약세 신호가 우세, 추격 매수는 신중",
        "매도": "추세 훼손, 리스크 관리가 우선",
    }.get(label, "")
    return f"{' · '.join(bits)} — {tail}"


# ---------------------------------------------------------------- refresh


def analyze(symbol, kind):
    res = yahoo_chart(symbol)
    if kind == "index":
        return build_item(symbol, res, {}, [], kind)
    name = NAME_KO.get(symbol)
    fund = get_fundamentals(symbol)
    if fund.get("name"):
        name = name or fund["name"]
    if not name:
        name = (res.get("meta") or {}).get("shortName")
    news = get_news(symbol, name)
    return build_item(symbol, res, fund, news, kind)


def save_snapshot(item):
    con = db()
    con.execute(
        "INSERT INTO snapshots(symbol, payload, fetched_at) VALUES(?, ?, ?) "
        "ON CONFLICT(symbol) DO UPDATE SET payload=excluded.payload, "
        "fetched_at=excluded.fetched_at",
        (item["symbol"], json.dumps(item, ensure_ascii=False), kst_now()),
    )
    con.commit()
    con.close()


def refresh_all():
    symbols = [(s, "index") for s in INDEX_SYMBOLS] + [(s, "stock") for s in watch_symbols()]
    failed = []
    done = 0
    # 미국 종목 재무가 만료됐으면 crumb 을 미리 한 번 받아 둔다(병렬 요청 전).
    has_us = any(not s.endswith((".KS", ".KQ")) for s, k in symbols if k == "stock")
    if has_us:
        needs = any(
            cache_row("fundamentals", s, 6 * 3600) is None
            for s, k in symbols if k == "stock" and not s.endswith((".KS", ".KQ"))
        )
        if needs:
            yahoo_auth()

    with ThreadPoolExecutor(max_workers=10) as pool:
        futures = {pool.submit(analyze, s, k): s for s, k in symbols}
        for fut in as_completed(futures):
            sym = futures[fut]
            try:
                save_snapshot(fut.result())
                done += 1
            except Exception as exc:
                failed.append({"symbol": sym, "error": str(exc)[:120]})

    if done:
        set_meta("updated_at", kst_now())
    payload = build_payload()
    payload["failed"] = failed
    return payload


def empty_item(symbol, kind):
    if kind == "index":
        name, ticker = INDEX_META.get(symbol, (symbol, symbol))
        market = "INDEX"
    else:
        name = NAME_KO.get(symbol, symbol)
        ticker = symbol.split(".")[0]
        market = "KRX" if symbol.endswith(".KS") else ("KOSDAQ" if symbol.endswith(".KQ") else "US")
    return {
        "symbol": symbol,
        "kind": kind,
        "name": name,
        "ticker": ticker,
        "market": market,
        "currency": "KRW" if market in ("KRX", "KOSDAQ", "INDEX") else "USD",
        "price": None,
        "change": None,
        "changePct": None,
        "signal": "na",
        "signalLabel": "대기",
        "summary": "시세를 아직 받지 못했습니다.",
        "spark": [],
        "spark60": [],
        "asOf": None,
    }


def build_payload():
    con = db()
    rows = con.execute("SELECT symbol, payload FROM snapshots").fetchall()
    con.close()
    stored = {}
    for r in rows:
        try:
            stored[r["symbol"]] = json.loads(r["payload"])
        except Exception:
            continue

    indices = [stored.get(s) or empty_item(s, "index") for s in INDEX_SYMBOLS]
    items = [stored.get(s) or empty_item(s, "stock") for s in watch_symbols()]

    counts = {"strongbuy": 0, "buy": 0, "hold": 0, "caution": 0, "sell": 0}
    for it in items:
        v = (it.get("verdict") or {}).get("code")
        if v in counts:
            counts[v] += 1

    return {
        "updatedAt": get_meta("updated_at") or "",
        "indices": indices,
        "items": items,
        "summary": {
            "count": len(items),
            "buy": counts["strongbuy"] + counts["buy"],
            "hold": counts["hold"],
            "caution": counts["caution"] + counts["sell"],
        },
    }


# ---------------------------------------------------------------- routes


@app.before_request
def _block_private_files():
    """정적 서빙 폴더에서 소스·DB 같은 내부 파일은 내보내지 않는다."""
    path = request.path
    if path.startswith("/api/") or path == "/":
        return None
    lowered = path.lower()
    if lowered.endswith((".db", ".py", ".pyc", ".zip", ".log", "requirements.txt")) or "/." in path or "readme" in lowered:
        return ("Not found", 404)
    return None


@app.get("/")
def index():
    return send_from_directory(BASE_DIR, "index.html")


@app.get("/api/ping")
def ping():
    """PWA 가 백엔드 유무를 0.1초 안에 판별하는 가벼운 엔드포인트."""
    init_db()
    con = db()
    count = con.execute("SELECT COUNT(*) AS n FROM snapshots").fetchone()["n"]
    con.close()
    return jsonify(
        ok=True,
        mode="backend",
        app="stock-pwa",
        version=APP_VERSION,
        snapshots=count,
        updatedAt=get_meta("updated_at") or "",
    )


@app.get("/api/load")
def load():
    init_db()
    con = db()
    count = con.execute("SELECT COUNT(*) AS n FROM snapshots").fetchone()["n"]
    con.close()
    if count == 0:
        return jsonify(refresh_all())
    return jsonify(build_payload())


@app.post("/api/refresh")
def refresh():
    init_db()
    return jsonify(refresh_all())


def normalize_query(raw):
    q = (raw or "").strip().upper().replace(" ", "")
    if not q:
        raise ValueError("종목 코드를 입력해 주세요.")
    if re.fullmatch(r"\d{6}", q):
        return [f"{q}.KS", f"{q}.KQ"]
    if re.fullmatch(r"\d{6}\.(KS|KQ)", q):
        return [q]
    if re.fullmatch(r"[A-Z][A-Z0-9.\-]{0,9}", q):
        return [q]
    raise ValueError("6자리 종목 코드(예: 035720) 또는 미국 티커(예: MSFT)를 입력해 주세요.")


@app.post("/api/watchlist/add")
def watchlist_add():
    init_db()
    body = request.get_json(silent=True) or {}
    try:
        candidates = normalize_query(body.get("query") or body.get("symbol"))
    except ValueError as exc:
        return jsonify(error=str(exc)), 400

    existing = set(watch_symbols())
    item = None
    last_error = None
    for sym in candidates:
        if sym in existing:
            return jsonify(error=f"{sym}은(는) 이미 관심종목에 있습니다.", data=build_payload()), 409
        try:
            item = analyze(sym, "stock")
            break
        except Exception as exc:
            last_error = str(exc)
            continue

    if item is None:
        return jsonify(error="종목을 찾지 못했습니다. 코드나 티커를 확인해 주세요.", detail=last_error), 404

    save_snapshot(item)
    con = db()
    nxt = con.execute("SELECT COALESCE(MAX(ord), 0) + 1 AS n FROM watchlist").fetchone()["n"]
    con.execute("INSERT OR IGNORE INTO watchlist(symbol, ord) VALUES(?, ?)", (item["symbol"], nxt))
    con.commit()
    con.close()

    payload = build_payload()
    payload["added"] = item["symbol"]
    return jsonify(payload)


@app.post("/api/watchlist/remove")
def watchlist_remove():
    init_db()
    body = request.get_json(silent=True) or {}
    symbol = (body.get("symbol") or "").strip()
    if not symbol:
        return jsonify(error="삭제할 종목을 지정해 주세요."), 400
    con = db()
    con.execute("DELETE FROM watchlist WHERE symbol=?", (symbol,))
    con.execute("DELETE FROM snapshots WHERE symbol=?", (symbol,))
    con.commit()
    con.close()
    payload = build_payload()
    payload["removed"] = symbol
    return jsonify(payload)


if __name__ == "__main__":
    import sys

    if "--export" in sys.argv:
        # 정적 배포용 스냅샷 파일 생성: python app.py --export [경로]
        init_db()
        con = db()
        n = con.execute("SELECT COUNT(*) AS n FROM snapshots").fetchone()["n"]
        con.close()
        payload = refresh_all() if n == 0 else build_payload()
        target = BASE_DIR
        rest = [a for a in sys.argv[sys.argv.index("--export") + 1:] if not a.startswith("-")]
        if rest:
            target = os.path.abspath(rest[0])
            if os.path.isdir(target):
                target = os.path.join(target, "snapshot.json")
        else:
            target = os.path.join(BASE_DIR, "snapshot.json")
        with open(target, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=1)
        print(f"[Stock] snapshot → {target}  ({len(payload['items'])} 종목, {len(payload['indices'])} 지수, {payload['updatedAt']})")
        raise SystemExit(0)

    init_db()
    host = os.environ.get("HOST", "127.0.0.1")
    port = int(os.environ.get("PORT", "5000"))
    print(f"[Stock] http://{host}:{port}  (DB: {DB_PATH})")
    app.run(host=host, port=port, debug=False)
