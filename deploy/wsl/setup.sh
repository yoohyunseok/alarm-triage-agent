#!/usr/bin/env bash
# 내 PC(Windows)의 WSL2 Ubuntu에 시연 환경 설치. Ubuntu 창에서 (경로를 따옴표로 감쌈):
#   bash "/mnt/c/Users/UserName/OneDrive/바탕 화면/ENSAPIA/alarm-agent/deploy/wsl/setup.sh"
# 하는 일: PC 폴더의 코드를 리눅스 쪽(~/alarm-agent)으로 복사 → Node·Docker·Go 설치 → 온콜 웹사이트 실행
#          → 쇼핑몰(Online Boutique) 빌드·실행(뒤에서 20~40분, 기록: ~/ob-build.log)
# 코드를 PC에서 고친 뒤 다시 실행하면 코드만 새로 복사하고 웹사이트를 다시 시작한다(.env와 기록은 그대로).
# 열리는 주소(Windows 브라우저): 온콜 웹 http://localhost:8787 · 쇼핑몰 http://localhost:8080
set -euo pipefail
SRC=$(cd "$(dirname "$0")/../.." && pwd)
APP="$HOME/alarm-agent"
say(){ printf '\n\033[1;36m== %s\033[0m\n' "$*"; }

if [ "$(ps -p 1 -o comm=)" != "systemd" ]; then
  printf '[boot]\nsystemd=true\n' | sudo tee /etc/wsl.conf >/dev/null
  echo "WSL에서 systemd를 켰습니다. Windows 터미널(PowerShell)에서 'wsl --shutdown' 실행 → Ubuntu를 다시 열고 이 명령을 한 번 더 실행하세요."; exit 0
fi

say "1/6 코드 복사 (PC 폴더 → $APP)"
sudo apt-get update -qq >/dev/null; sudo apt-get install -y -qq rsync unzip curl ca-certificates openssl build-essential >/dev/null
EX=(--exclude .git --exclude node_modules --exclude 'data/state/' --exclude data/audit.jsonl --exclude 'live/env/state.json')
[ -f "$APP/.env" ] && EX+=(--exclude .env)   # 처음 한 번만 .env를 가져오고, 이후에는 리눅스 쪽 값을 유지
mkdir -p "$APP"; rsync -a "${EX[@]}" "$SRC/" "$APP/"
cd "$APP"; echo "  복사함: $(find . -type f | wc -l)개 파일"

say "2/6 Node 22 설치"
if ! command -v node >/dev/null || ! node -v | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - >/dev/null; sudo apt-get install -y -qq nodejs >/dev/null
fi
node -v
npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1 || true

say "3/6 설정 파일(.env)"
touch .env; sed -i 's/\r$//' .env; chmod 600 .env
setenv(){ grep -v "^$1=" .env > .env.tmp || true; echo "$1=$2" >> .env.tmp; mv .env.tmp .env; chmod 600 .env; }
has(){ grep -q "^$1=..*" .env; }
setenv PUBLIC_BASE_URL "http://localhost:8787"
has SESSION_SECRET || setenv SESSION_SECRET "$(openssl rand -hex 32)"
NEWPW=""
if ! has ONCALL_PASSWORD; then NEWPW=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-16); setenv ONCALL_PASSWORD "$NEWPW"; fi
has GEMINI_API_KEY || echo "  (주의) GEMINI_API_KEY가 없음: AI 조사는 '규칙 판정만 적용'으로 동작"

say "4/6 Docker·Go 설치"
if ! command -v docker >/dev/null; then curl -fsSL https://get.docker.com | sudo sh >/dev/null; fi
sudo systemctl enable --now docker >/dev/null 2>&1
sudo usermod -aG docker "$USER"
if [ ! -x /usr/local/go/bin/go ]; then
  GOV=$(curl -fsSL 'https://go.dev/VERSION?m=text' | head -1)
  curl -fsSL "https://go.dev/dl/$GOV.linux-amd64.tar.gz" | sudo tar -C /usr/local -xz
fi
echo 'export PATH=$PATH:/usr/local/go/bin' | sudo tee /etc/profile.d/go.sh >/dev/null
sudo docker version --format '  Docker {{.Server.Version}}'

say "5/6 온콜 웹사이트를 서비스로 등록 (Ubuntu가 켜지면 자동 시작)"
sudo tee /etc/systemd/system/alarm-web.service >/dev/null <<UNIT
[Unit]
Description=alarm-agent web
After=network-online.target docker.service
[Service]
User=$USER
WorkingDirectory=$APP
Environment=PORT=8787
ExecStart=$(command -v node) server.js
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
sudo tee /etc/systemd/system/alarm-watch.service >/dev/null <<UNIT
[Unit]
Description=alarm-agent live watcher
After=alarm-web.service docker.service
[Service]
User=$USER
WorkingDirectory=$APP
ExecStart=$(command -v node) live/watch.js
Restart=on-failure
UNIT
sudo systemctl daemon-reload
sudo systemctl enable alarm-web >/dev/null 2>&1
sudo systemctl restart alarm-web
sleep 3
curl -fsS -o /dev/null http://localhost:8787/ && echo "  열림: http://localhost:8787 (Windows 브라우저에서도 이 주소)" || echo "  아직 안 열림: journalctl -u alarm-web -n 30 으로 확인"

say "6/6 쇼핑몰(Online Boutique) 빌드·실행"
if sudo docker image inspect ob/frontend:v1 >/dev/null 2>&1 && sudo docker image inspect ob/cartservice:v1 >/dev/null 2>&1; then
  (cd live/env && sudo docker compose -p boutique up -d >/dev/null 2>&1) && echo "  이미 빌드됨 → 실행함: http://localhost:8080"
elif pgrep -f "live/env/build.sh" >/dev/null; then
  echo "  빌드가 이미 진행 중: tail -f ~/ob-build.log"
else
  nohup setsid sudo -u "$USER" sg docker -c "export PATH=\$PATH:/usr/local/go/bin; bash live/env/build.sh && cd live/env && docker compose -p boutique up -d && echo 쇼핑몰_실행_완료" > "$HOME/ob-build.log" 2>&1 < /dev/null &
  echo "  빌드 시작. 20~40분 걸림. 진행 상황: tail -f ~/ob-build.log  (마지막 줄 '쇼핑몰_실행_완료'면 끝, 빠져나오기 Ctrl+C)"
fi

cat <<DONE

==================== 완료 ====================
 온콜 웹사이트 : http://localhost:8787
 쇼핑몰        : http://localhost:8080   (빌드가 끝난 뒤 열림)
$( [ -n "$NEWPW" ] && echo " 온콜 비밀번호 : $NEWPW   ← 메모해 두세요. 다시 보려면: grep ONCALL_PASSWORD ~/alarm-agent/.env" )
 시연 도우미   : bash ~/alarm-agent/deploy/gcp/demo.sh   (start · log · deploy · stop · reset)
 서버 기록     : journalctl -u alarm-web -n 50
==============================================
DONE
