/* [Stock] PWA 설정 — 이 파일만 고치면 코드는 건드리지 않아도 됩니다.
 *
 * 비어 있는 값(주석 처리)이면 기본 동작:
 *   - 백엔드: 같은 주소의 api/ping, api/load, api/refresh 를 먼저 시도
 *   - 정적 모드: 아래 기본 공개 프록시 3곳을 차례로 시도
 *
 * 공개 CORS 프록시는 수시로 막히거나 유료화됩니다. 안정적으로 쓰시려면
 * 본인 소유의 아주 작은 프록시(Cloudflare Worker 등)를 하나 두고
 * proxies 배열 맨 앞에 넣는 것이 가장 확실합니다. (README 참고)
 */
window.STOCK_CONFIG = {
  /* 백엔드가 다른 주소에 있으면 여기에 (예: "https://stock-api.example.com").
     비워 두면 같은 사이트의 api/* 를 씁니다. */
  apiBase: "",

  /* 시세를 받아올 CORS 프록시. {url} 자리에 인코딩된 원본 주소가 들어갑니다.
     문자열 끝에 붙이는 방식도 됩니다: "https://my-proxy.workers.dev/?u=" */
  proxies: [
    "https://api.allorigins.win/raw?url={url}",
    "https://corsproxy.io/?url={url}",
    "https://api.codetabs.com/v1/proxy?quest={url}"
  ],

  /* 같은 사이트에 두는 스냅샷 파일. (예: GitHub Pages + 정기 갱신)
     있으면 프록시 없이도 최신 계산 결과를 받아옵니다. */
  snapshotUrl: "snapshot.json"
};
