# [Stock] — 통합 주식 분석 PWA

관심종목을 **5개 분석 프레임워크**로 계산해 "적극매수 / 매수 / 관망 / 주의 / 매도" 판단을
보여주는 주식 터미널을, 브라우저에서 앱처럼 설치해 쓰는 **PWA(Progressive Web App)** 로 만든 패키지입니다.
화면·색·계산 규칙은 피클 미니앱 `[Stock]` 과 동일하고, 여기에 앱 설치·오프라인 실행·단독 실행을 붙였습니다.

> **배포 주소:** https://master1skystar-sudo.github.io/stock-pwa/
> (저장소: https://github.com/master1skystar-sudo/stock-pwa — Pages 소스는 `gh-pages` 브랜치 `/ (root)`)

```
stock-pwa/
├── index.html                 화면 (미니앱과 같은 디자인 + PWA 메타 태그)
├── app.js                     앱 로직 + 백엔드/정적 이중 데이터 계층 + 계산 엔진
├── config.js                  설정(프록시·백엔드 주소·snapshot 경로) ← 여기만 고치면 됨
├── seed-data.js               첫 실행용 시드 스냅샷(마지막 계산 결과)
├── manifest.json              PWA 매니페스트(이름·아이콘·테마)
├── sw.js                      서비스 워커(앱 셸 캐시 + 네트워크 우선 API)
├── icons/                     icon-192 / icon-512 / maskable-512 / apple-touch-180
├── app.py                     Flask 백엔드 + PWA 정적 서버 (+ `--export`)
├── requirements.txt           flask, requests
└── README.md
```

---

## 1. 두 가지로 동작합니다

| | **정적 PWA 모드** | **백엔드 모드** |
|---|---|---|
| 실행 방법 | 파일을 그대로 웹 호스팅 (GitHub Pages, Netlify 등) | `python app.py` |
| 판별 | `api/ping` 이 없으면 자동으로 이 모드 | `api/ping` 응답이 있으면 자동 |
| 상태 배지 | **정적 PWA 모드 · 캐시/로컬 저장** | **실시간 백엔드 연결됨** |
| 시세·지표 계산 | 브라우저에서 직접 (같은 규칙을 JS로 옮김) | 서버가 계산해 SQLite에 저장 |
| 재무(PER/PBR 등)·뉴스 | 새로 받지 않고 **마지막 스냅샷 값 유지** | 네이버 금융 / Yahoo 에서 새로 수집 |
| 관심종목·메모 | 이 기기의 `localStorage` | 서버 DB |
| 업데이트 버튼 | 공개 시세를 프록시 경유로 받아 재계산 | 서버가 병렬로 새로 받아 재계산 |

두 모드 모두 **실패해도 화면이 깨지지 않습니다.** 네트워크가 없으면 마지막에 저장된
스냅샷을 그대로 보여주고, 토스트로 "이전 데이터를 보여줍니다"만 알립니다.

---

## 2. 정적 PWA 로 올리기 (가장 간단)

이 폴더를 그대로 웹 서버 루트에 두면 됩니다. GitHub Pages 라면:

1. 저장소에 이 폴더의 파일을 **루트에** 올립니다.
2. Settings → Pages → Source: `Deploy from a branch` → `main`(또는 `gh-pages`) / `/ (root)`.
3. 잠시 뒤 `https://<계정>.github.io/<저장소>/` 접속 → 주소창의 **설치** 또는 브라우저 메뉴의
   **"홈 화면에 추가"**.

> 이 저장소는 `gh-pages` 브랜치를 배포 소스로 켜 두었습니다(`main` 과 내용 동일). 새 파일을 올릴 때는
> `main` 에 커밋한 뒤 `git push origin main:gh-pages` 로 배포 브랜치도 함께 밀어 주세요.

> `index.html` 은 `./` 기준 상대 경로만 쓰므로 하위 폴더 배포도 그대로 동작합니다.
> **HTTPS(또는 localhost)** 여야 서비스 워커·설치가 동작합니다.

### 폰에 설치하기

- **Android(Chrome)**: 주소 열기 → 우측 상단 ⋮ → **앱 설치** / **홈 화면에 추가**.
  앱 안의 `＋ 홈 화면에 추가` 칩을 눌러도 됩니다(설치 프롬프트가 뜰 때만 보입니다).
- **iPhone(Safari)**: 공유 → **홈 화면에 추가**. (iOS 는 Safari 로만 설치됩니다)

설치 후에는 주소창 없이 전체 화면으로 열리고, 비행기 모드에서도 마지막 데이터로 열립니다.

---

## 3. 백엔드로 돌리기 (재무·뉴스까지 최신)

```bash
cd stock-pwa
python -m venv .venv && source .venv/bin/activate     # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python app.py                                          # http://127.0.0.1:5000
# 외부 기기에서 접속:  HOST=0.0.0.0 PORT=8000 python app.py
```

- 첫 `api/load` 는 스냅샷이 비어 있으면 자동으로 한 번 전부 받아옵니다(수십 초).
- 이후 **업데이트** 버튼이 `api/refresh` 로 새 데이터를 받습니다.
- DB 파일은 기본으로 이 폴더의 `stock_terminal.db` 에 생깁니다(`DATA_DIR` 로 변경 가능).
- 같은 서버가 PWA 정적 파일까지 서빙하므로, 폰에서 `http://<PC IP>:5000` 을 열어 설치하면
  백엔드 모드로 동작합니다. (HTTPS 가 아니라 설치 배너는 안 뜰 수 있습니다)

### 정적 배포용 스냅샷 만들기

```bash
python app.py --export snapshot.json     # 또는  --export public/  (폴더를 주면 그 안에 생성)
```

`snapshot.json` 이 사이트에 있으면, 정적 PWA 는 **프록시 없이** 그것을 먼저 읽어 최신 계산 결과를
보여줍니다(로컬 캐시보다 새로울 때만). 즉 "백엔드는 어디선가 돌리고, 결과만 정적 사이트에 커밋"
하는 방식이 가장 안정적입니다.

<details open>
<summary>정기 갱신 워크플로: <code>.github/workflows/update-snapshot.yml</code></summary>

이 파일을 저장소에 추가하면 `snapshot.json` 이 자동으로 갱신됩니다.
(만드는 방법: https://github.com/<계정>/<저장소>/new/main?filename=.github/workflows/update-snapshot.yml 를 열고 아래 YAML을 그대로 붙여넣기 → Commit)

- **자동 실행**: `07:00 KST`(개장 전) 평일, `16:10 KST`(KRX 마감 후) 평일
- **수동 실행**: 저장소 **Actions** 탭 → `refresh-snapshot` → **Run workflow**
- 하는 일: `pip install -r requirements.txt` → `python app.py --export snapshot.json` → 값이 비어 있지 않은지 검사 → 바뀐 경우에만 `main` 과 배포 브랜치 `gh-pages` 에 커밋·푸시
- `stock_terminal.db` 는 `.gitignore` 로 제외되어 러너에서 매번 새로 만들어집니다(관심종목은 `app.py` 의 `DEFAULT_WATCHLIST`).

> GitHub 는 저장소에 60일간 커밋 활동이 없으면 예약 워크플로를 자동으로 끕니다.
> 그때는 Actions 탭에서 `refresh-snapshot` 을 다시 활성화(Enable)하면 됩니다.

```yaml
name: refresh-snapshot

on:
  schedule:
    - cron: "0 22 * * 0-4"   # 07:00 KST (월~금)
    - cron: "10 7 * * 1-5"   # 16:10 KST (월~금)
  workflow_dispatch:

permissions:
  contents: write

concurrency:
  group: refresh-snapshot
  cancel-in-progress: false

jobs:
  refresh:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: "3.12"
          cache: pip
      - name: Install dependencies
        run: |
          python -m pip install --upgrade pip
          pip install -r requirements.txt
      - name: Export snapshot.json
        run: python app.py --export snapshot.json
      - name: Validate snapshot.json
        run: |
          python -c "import json,sys; d=json.load(open('snapshot.json',encoding='utf-8')); items=d.get('items') or []; idx=d.get('indices') or []; print('updatedAt', d.get('updatedAt'), '| items', len(items), '| indices', len(idx)); sys.exit(0 if items and idx else 'snapshot is empty')"
      - name: Commit to main and to the gh-pages deploy branch
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          git add snapshot.json
          if git diff --cached --quiet; then
            echo "snapshot 변화 없음 — 커밋 건너뜀"
            exit 0
          fi
          git commit -m "chore: refresh snapshot ($(date -u +%Y-%m-%dT%H:%MZ))"
          git push origin HEAD:main
          git push origin HEAD:gh-pages
```

</details>

---

## 4. 정적 모드의 실시간 시세 — 현실적인 안내

브라우저는 다른 사이트(Yahoo Finance)를 직접 읽지 못합니다(CORS). 그래서 `app.js` 는
**같은 출처 snapshot.json → 직접 호출 → 공개 CORS 프록시 순서**로 시도하고, 되는 경로를 기억해
다음부터 그 경로만 씁니다. 실패하면 저장된 스냅샷을 그대로 보여줍니다.

> ⚠️ **공개 CORS 프록시는 수시로 막히거나 유료화됩니다.** (2026-12 현재 이 패키지에 기본으로 넣은
> allorigins / corsproxy.io / codetabs 는 각각 500·유료화·521 로 응답해 사실상 사용할 수 없는 상태였습니다.)
> 그래서 **정적 모드에서 "업데이트"가 항상 성공한다고 기대하지 마시고**, 아래 둘 중 하나를 권합니다.

1. **snapshot.json + 정기 갱신**(위 3번) — 프록시가 필요 없어 가장 안정적입니다.
2. **내 프록시 하나 두기** — Cloudflare Workers 무료 티어로 5분이면 됩니다.
   `config.js` 의 `proxies` 맨 앞에 주소를 넣으세요. 예: `"https://stock-proxy.내이름.workers.dev/?u={url}"`

```js
// Cloudflare Worker 예시 (Yahoo 차트만 중계)
export default {
  async fetch(request) {
    const target = new URL(request.url).searchParams.get("u");
    if (!target) return new Response("missing u", { status: 400 });
    const r = await fetch(target, { headers: { "user-agent": "Mozilla/5.0" } });
    return new Response(r.body, {
      status: r.status,
      headers: {
        "content-type": r.headers.get("content-type") || "application/json",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=60"
      }
    });
  }
};
```

`config.js` 전체 옵션:

```js
window.STOCK_CONFIG = {
  apiBase: "",                 // 백엔드가 다른 주소면 "https://api.example.com"
  proxies: ["https://.../?u={url}"],   // {url} 자리에 인코딩된 원본 주소
  snapshotUrl: "snapshot.json"         // "" 로 두면 snapshot 조회 안 함
};
```

---

## 5. 화면 구성 (미니앱과 동일)

- **상단**: KRX 장중/마감 표시, KST 시계, 연결 모드 배지, `업데이트` 버튼
- **지수 테이프**: 코스피 · 코스닥 · S&P500 · 나스닥 · 원/달러
- **관심종목 카드**: 현재가, 등락, 30일 수익률, 스파크라인, 판단 배지(적극매수~매도), 20/60일선 배열, 신뢰도
- **상세 시트 4탭**
  - 의사결정: 통합 점수·신뢰도·리스크, 강세/약세 근거, MA/RSI/변동성/거래량, 지지·저항·손절 참고, 체크리스트
  - 에이전트: 5개 페르소나(가치·모멘텀·기술적 추세·리스크·뉴스) 점수와 합의
  - 최근 30일: 30일/90일 수익률, 60거래일 차트, 고가·저가 위치, 거래량 배율, 최근 뉴스
  - 재무·지표: 시가/고가/저가/52주/시총/PER/PBR/EPS/배당/베타 + **메모**(기기에 저장) + 관심종목 빼기
- 종목 추가: 한국 6자리 코드(코스피→코스닥 자동 확인) 또는 미국 티커

계산 가중치: 가치 22% · 모멘텀 26% · 추세 27% · 리스크 15% · 뉴스 10%
(기술적 지표는 `daily_stock_analysis`, 페르소나 구조는 `ai-hedge-fund`,
30일 뉴스 심리는 `last30days`, 판단 프레임은 `TradingAgents`/`OpenBB` 흐름을 따릅니다.)

---

## 6. 데이터와 한계

- 시세: Yahoo Finance 차트(1년 일봉) · 한국 재무: 네이버 금융 모바일 · 미국 재무: Yahoo quoteSummary ·
  뉴스: 네이버 뉴스 / Yahoo 뉴스
- 정적 모드에서는 **재무·뉴스를 새로 수집하지 않습니다.** 마지막 백엔드 스냅샷 값을 그대로 보여주고,
  재무 탭 출처에 그대로 표시됩니다. 시세·지표·판단 점수는 브라우저에서 다시 계산합니다.
- 정적 모드의 판단 점수는 백엔드와 **같은 규칙**을 옮긴 것이라 값이 일치합니다(검증 완료, 아래 7번).
- 가격은 지연될 수 있고, 모든 점수는 공개 데이터를 규칙으로 계산한 **참고용**입니다. 투자 자문·매매 권유가 아닙니다.

---

## 7. 검증한 것

| 항목 | 결과 |
|---|---|
| `manifest.json` JSON 유효성, 필수 필드 | 통과 |
| `sw.js` / `app.js` / `config.js` 문법 | 통과 (esprima 파싱) |
| 아이콘 4종 PNG 유효성·크기(192/512/512 maskable/180) | 통과 |
| `app.py` 구문·기동, `/api/ping` `/api/load` 응답 | 통과 |
| 정적 파일 서빙(index·app.js·sw.js·manifest·icons) | 통과 |
| 소스/DB 노출 차단(`/app.py`, `/stock_terminal.db` → 404) | 통과 |
| **JS 계산 엔진 ↔ 파이썬 계산 엔진 값 일치** (삼성전자·NVDA·코스피, 21개 지표 + 판단점수·에이전트 점수) | 완전 일치 |
| 정적 모드 전체 흐름(프록시 실패→다른 프록시 성공→12종목 재계산·저장) | 통과 |
| 네트워크 완전 차단 상태의 부팅·렌더(카드/테이프/요약/배지) | 통과 |

실제 화면은 배포된 https://master1skystar-sudo.github.io/stock-pwa/ 를 Chrome 에서 직접 열어 확인했습니다
(지수 테이프·관심종목 7장 카드·판단 배지·“정적 PWA 모드” 배지 정상 표시, `snapshot.json` 로딩 확인).
어색한 부분이 있으면 알려주세요.

---

## 8. 문제 해결

- **"정적 PWA 모드"인데 업데이트가 실패** → 4번 항목. `config.js` 에 프록시를 넣거나 `snapshot.json` 을 두세요.
- **설치 버튼이 안 보임** → HTTPS 여야 하고, iOS 는 Safari 공유 → 홈 화면에 추가만 지원합니다.
- **업데이트했는데 화면이 그대로** → 서비스 워커 캐시입니다. 새로고침 2회 또는 브라우저 설정에서
  사이트 데이터 삭제 후 다시 열면 새 버전이 적용됩니다.
- **관심종목이 사라짐** → 정적 모드는 브라우저 저장소를 쓰므로 시크릿 모드·사이트 데이터 삭제 시 초기화됩니다.
  (백엔드 모드는 서버 DB 에 남습니다)
