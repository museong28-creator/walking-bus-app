# 몇분 걸음

내가 실제로 걷는 속도로 도착 시간을 알려 주는 지도 웹앱입니다. 휴대폰 브라우저(iPhone Safari 포함)에 맞춰 만들었습니다.

- 사이트: https://museong28-creator.github.io/walking-bus-app/
- 미리보기(배포 전 확인용): https://museong28-creator.github.io/walking-bus-app/preview/
- [개인정보 및 외부 서비스 안내](docs/PRIVACY.md)

## 할 수 있는 것

- Google 계정으로 로그인하면 카카오 지도가 화면 가득 열립니다.
- 30초 정도 걸어서 내 보행 속도를 측정하고 이 기기에 저장합니다. 직접 입력할 수도 있습니다.
- 장소를 검색하거나 지도를 눌러 목적지를 정하면, 실제 도보 경로와 내 속도로 도착 예상 시간을 바로 보여 줍니다.
- 걷는 동안 최근 속도와 남은 거리로 도착 시간을 갱신합니다. 멈추면 시간도 멈추고, GPS가 부정확하면 표시를 보류합니다.
- 약속 시간을 넣으면 지금 속도로 맞출 수 있는지 비교합니다.
- 대구대(정문1) 정류장의 894번 버스 도착 시간을 조회해 걷는 시간과 비교합니다(등록된 계정만).

## 아직 안 되는 것

- **목적지까지 탈 버스 추천**: 준비 중입니다. 버스 노선 데이터 연결이 필요합니다.
- **다른 정류장과 노선의 실시간 도착 정보**: 연결되어 있지 않습니다.
- **친구 위치 공유**: 공유 서버(`server/meeting-server.mjs`)를 따로 배포해야 동작합니다. 배포 후 `src/firebase-config.js`의 `SHARING_SERVER_ORIGIN`에 주소를 넣으면 서버 입력칸이 사라집니다.
- **경사, 신호 대기 반영**: 도착 시간에 반영하지 않습니다.
- **화면이 꺼진 상태의 측정**: 웹에서는 보장할 수 없어, 화면을 잠그면 측정을 멈춥니다.

도착 예상 시간은 추정치입니다. 실제 표지와 안전을 먼저 확인하세요.

## 실행

Node.js 22 이상이 필요합니다.

```sh
npm ci
npm run dev -- --osm
```

`http://127.0.0.1:3000`에서 열립니다. 카카오 지도 키와 Google 로그인은 공개 사이트 주소에서만 동작하도록 제한되어 있습니다. `--osm`을 붙이면 로컬에서 지도를 OpenStreetMap으로 대신 띄우고, 로그인은 로컬에서 되지 않습니다.

```sh
npm run check
```

문법 검사와 전체 테스트를 실행합니다.

## 배포

`.github/workflows/deploy.yml`이 자동으로 배포합니다.

- `main`에 합쳐지면 본 사이트(`gh-pages` 브랜치의 루트)에 반영됩니다.
- 작업 브랜치에 올리면 `/preview/`에만 반영됩니다.
- `docs/` 중에서는 `PRIVACY.md`만 공개됩니다.

## 구성

| 위치 | 내용 |
|---|---|
| `index.html`, `styles.css`, `src/` | 브라우저에서 도는 앱. 빌드 도구 없이 그대로 배포합니다 |
| `src/core.js` | 거리, 속도 추정, 도착 시간 계산 |
| `src/login-gate.js`, `src/firebase-session.js` | Google 로그인 |
| `server/navigation-api.mjs` | 버스 도착 정보 서버(Render). 로그인 확인과 사용량 제한 포함 |
| `server/meeting-server.mjs` | 친구 위치 공유 서버(미배포) |
| `tests/` | `node --test`로 실행하는 테스트 |
| `docs/` | 서버 설정과 내부 기록 |

## 외부 서비스

| 용도 | 서비스 |
|---|---|
| 지도, 장소 검색 | Kakao 지도 |
| 로그인 | Google / Firebase Authentication |
| 도보 경로 | FOSSGIS 공개 경로 서버 |
| 주변 정류장, 가로등 정보 | Overpass (OpenStreetMap) |
| 버스 도착 정보 | 국토교통부 TAGO (앱 서버 경유) |

무료 공개 서비스는 느리거나 잠시 멈출 수 있습니다.
