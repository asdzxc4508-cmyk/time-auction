# 시간 경매 (Time Auction)

친구들이 폰이나 PC 브라우저로 접속해서 같이 하는 실시간 눈치 게임.
버튼을 누르고 가장 오래 버틴 사람이 라운드를 가져가요.

- 방 만들기 → 4자리 코드 / 초대 링크로 친구 초대 (방당 최대 12명)
- 게임 진행과 시간 계산은 서버가 맡아요. 남의 남은 시간은 게임이 끝날 때까지 누구에게도 전송되지 않아요.
- 방장이 나가면 다음 사람이 자동으로 방장이 되고, 새로고침하거나 잠깐 끊겨도 같은 기기면 다시 들어와요.

## 내 컴퓨터에서 실행하기

[Node.js](https://nodejs.org) 18 이상이 필요해요.

```bash
npm install
npm start
```

브라우저에서 http://localhost:3000 을 열면 돼요.
같은 와이파이에 있는 친구는 `http://내컴퓨터IP:3000` 으로 들어올 수 있어요
(맥: 시스템 설정 › 네트워크, 윈도우: `ipconfig` 에서 IPv4 주소 확인).

## 인터넷에 올리기 (Render, 무료)

1. GitHub에 새 저장소를 만들고 이 폴더의 파일을 모두 올려요 (`node_modules` 폴더는 빼고).
   웹에서 하려면: 저장소 페이지 › Add file › Upload files 에 파일들을 끌어다 놓기.
2. https://render.com 에 GitHub 계정으로 가입해요.
3. New + › **Web Service** › 방금 만든 저장소 선택.
4. 설정
   - Runtime: **Node**
   - Build Command: `npm install`
   - Start Command: `npm start`
   - Instance Type: **Free**
5. Create Web Service → 1~3분 뒤 `https://이름.onrender.com` 주소가 생겨요. 이 주소를 친구들에게 보내면 끝.

무료 플랜은 15분 동안 아무도 안 들어오면 서버가 잠들어요.
다음에 처음 들어갈 때 30초~1분 정도 기다리면 깨어나요. 게임 중에는 잠들지 않아요.

Railway, Fly.io, 개인 서버(VPS)처럼 Node.js와 웹소켓을 지원하는 곳이면 어디든 같은 방법으로 올릴 수 있어요.
(Vercel, Netlify, GitHub Pages 같은 정적 호스팅은 웹소켓 서버를 못 돌려서 안 돼요.)

## 규칙 조정

`server.js` 위쪽 상수에서 바꿀 수 있어요.

| 상수 | 기본값 | 뜻 |
|---|---|---|
| `COUNTDOWN_MS` | 5000 | 경매 전 카운트다운 (ms) |
| `READY_TIMEOUT_MS` | 15000 | 누군가 누른 뒤 이 시간이 지나면 누른 사람끼리 시작 |
| `RESULT_MS` | 4500 | 라운드 결과를 보여주는 시간 |
| `MAX_PLAYERS` | 12 | 방 최대 인원 |
| `ROUND_CHOICES` / `TIME_CHOICES` | | 대기실에서 고를 수 있는 라운드 수 / 시간(초) |

## 파일 구성

- `server.js` — 게임 서버 (Express + Socket.IO). 방, 라운드 진행, 승패 판정
- `public/index.html` — 게임 화면 전부 (HTML·CSS·JS 한 파일)
