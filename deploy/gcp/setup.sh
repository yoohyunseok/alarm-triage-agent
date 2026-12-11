#!/usr/bin/env bash
# Google Cloud VM(Ubuntu 24.04)에 시연 환경 설치. VM의 SSH 창에서 한 번 실행:
#   bash ~/alarm-agent/deploy/gcp/setup.sh
# 1단계(약 3분): 온콜 웹사이트를 https 주소로 연다.
# 2단계(뒤에서 20~40분): Docker로 Online Boutique 쇼핑몰을 빌드해 띄운다. 진행 상황: tail -f ~/ob-build.log
# 다시 실행해도 안전하다(이미 된 단계는 건너뜀). 코드만 바꿨으면 deploy/gcp/update.sh
set -euo pipefail
APP=$(cd "$(dirname "$0")/../.." && pwd)
cd "$APP"
say(){ printf '\n\033[1;36m== %s\033[0m\n' "$*"; }

IP=$(curl -s -H Metadata-Flavor:Google http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip || true)
[ -n "$IP" ] || { echo "외부 IP를 못 찾음. VM에 외부 IP가 있는지 확인"; exit 1; }
HOST="${IP//./-}.sslip.io"     # 도메인 없이 IP로 https 인증서를 받기 위한 무료 주소
BASE="https://$HOST"

say "1/6 기본 도구 (Node 22, Caddy)"
sudo apt-get update >/dev/null; sudo apt-get install -y unzip >/dev/null
if ! command -v node >/dev/null || ! node -v | grep -q '^v22'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - >/dev/null
  sudo apt-get install -y nodejs >/dev/null
fi
if ! command -v caddy >/dev/null; then
  sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl gpg >/dev/null
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | sudo gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  sudo apt-get update >/dev/null && sudo apt-get install -y caddy >/dev/null
fi
node -v; caddy version | head -1

say "2/6 설정 파일(.env) 채우기"
# PC의 .env를 SSH 창에서 따로 올렸으면(홈 폴더에 생김) 가져온다
[ -f "$HOME/.env" ] && mv "$HOME/.env" .env && echo "  올린 .env를 가져옴"
touch .env; sed -i "s/\r$//" .env; chmod 600 .env
setenv(){ grep -v "^$1=" .env > .env.tmp || true; echo "$1=$2" >> .env.tmp; mv .env.tmp .env; chmod 600 .env; }
has(){ grep -q "^$1=..*" .env; }
setenv PUBLIC_BASE_URL "$BASE"
setenv TRUST_PROXY 1   # Caddy 뒤라 실제 접속 IP는 X-Forwarded-For로 받는다
has SESSION_SECRET || setenv SESSION_SECRET "$(openssl rand -hex 32)"
NEWPW=""
if ! has ONCALL_PASSWORD; then NEWPW=$(openssl rand -base64 18 | tr -d '/+=' | cut -c1-16); setenv ONCALL_PASSWORD "$NEWPW"; fi
has GEMINI_API_KEY || echo "  (주의) GEMINI_API_KEY가 없음: AI 조사는 '규칙 판정만 적용'으로 동작"
npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1 || true

say "3/6 웹사이트를 서비스로 등록 (VM이 켜지면 자동 시작)"
sudo tee /etc/systemd/system/alarm-web.service >/dev/null <<UNIT
[Unit]
Description=alarm-agent web
After=network-online.target
[Service]
User=$USER
WorkingDirectory=$APP
Environment=PORT=8787
ExecStart=$(command -v node) server.js
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now alarm-web >/dev/null 2>&1
sudo systemctl restart alarm-web

say "4/6 https 주소 연결 (Caddy가 인증서를 자동으로 받음)"
sudo tee /etc/caddy/Caddyfile >/dev/null <<CADDY
$HOST {
  reverse_proxy 127.0.0.1:8787
}
shop.$HOST {
  reverse_proxy 127.0.0.1:8080
}
CADDY
sudo systemctl reload caddy || sudo systemctl restart caddy
ok=""
for i in $(seq 1 30); do
  if curl -fsS -o /dev/null "$BASE/"; then ok=1; break; fi; sleep 4
done
[ -n "$ok" ] && echo "  열림: $BASE" || echo "  아직 안 열림. 1~2분 뒤 브라우저로 $BASE 를 열어 보고, 안 되면 VM 설정에서 'HTTP/HTTPS 트래픽 허용'이 켜져 있는지 확인"

say "5/6 Docker·Go 설치"
if ! command -v docker >/dev/null; then curl -fsSL https://get.docker.com | sudo sh >/dev/null; fi
sudo usermod -aG docker "$USER"
if ! command -v go >/dev/null && [ ! -x /usr/local/go/bin/go ]; then
  GOV=$(curl -fsSL 'https://go.dev/VERSION?m=text' | head -1)
  curl -fsSL "https://go.dev/dl/$GOV.linux-amd64.tar.gz" | sudo tar -C /usr/local -xz
fi
echo 'export PATH=$PATH:/usr/local/go/bin' | sudo tee /etc/profile.d/go.sh >/dev/null
sudo systemctl restart alarm-web   # docker 그룹 권한을 받도록 다시 시작 (승인 후 실제 조치에 필요)
# 감시기(부하 + 지표 수집 + 알람 발송)는 시연할 때만 켠다: bash deploy/gcp/demo.sh start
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

say "6/6 쇼핑몰(Online Boutique) 빌드·실행을 뒤에서 시작"
if sudo docker image inspect ob/frontend:v1 >/dev/null 2>&1 && sudo docker image inspect ob/cartservice:v1 >/dev/null 2>&1; then
  sudo docker compose -f live/env/compose.yaml -p boutique up -d >/dev/null 2>&1 && echo "  이미 빌드됨 → 실행함"
else
  nohup setsid sudo -u "$USER" sg docker -c "export PATH=\$PATH:/usr/local/go/bin; bash live/env/build.sh && cd live/env && docker compose -p boutique up -d && echo 쇼핑몰_실행_완료" > "$HOME/ob-build.log" 2>&1 < /dev/null &
  echo "  빌드 시작. 20~40분 걸림. 진행 상황: tail -f ~/ob-build.log  (마지막 줄 '쇼핑몰_실행_완료'면 끝)"
fi

cat <<DONE

==================== 완료 ====================
 온콜 웹사이트 : $BASE
 쇼핑몰        : https://shop.$HOST   (빌드가 끝난 뒤 열림)
$( [ -n "$NEWPW" ] && echo " 온콜 비밀번호 : $NEWPW   ← 지금 메모해 두세요. 다시 보려면: grep ONCALL_PASSWORD ~/alarm-agent/.env" )
 서버 기록 보기: journalctl -u alarm-web -n 50
 시연 순서     : bash ~/alarm-agent/deploy/gcp/demo.sh  (도움말)
==============================================
DONE
