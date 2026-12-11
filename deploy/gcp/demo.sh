#!/usr/bin/env bash
# 시연 도우미 (VM의 SSH 창에서). 순서:
#   1) bash ~/alarm-agent/deploy/gcp/demo.sh start    감시 시작 (처음 상태로 되돌리고 5분 동안 평소 값 측정)
#   2) bash ~/alarm-agent/deploy/gcp/demo.sh log      감시 기록 보기 ('감시 시작' 줄이 나오면 장애를 넣어도 됨, 빠져나오기 Ctrl+C)
#   3) bash ~/alarm-agent/deploy/gcp/demo.sh deploy   장애 넣기: 주문 서비스 나쁜 배포 (약 5분 뒤 Slack 알림)
#      (다른 장애: runaway = 환율 서비스 CPU 폭주)
#   4) 웹 상세 화면에서 로그인 → 확인 → 승인. 실제 롤백과 회복 확인은 자동
#   5) bash ~/alarm-agent/deploy/gcp/demo.sh stop     감시 끄기 (부하도 멈춤)
#      bash ~/alarm-agent/deploy/gcp/demo.sh reset    모든 서비스를 처음 상태로
set -euo pipefail
cd "$(dirname "$0")/../.."
case "${1:-}" in
  start)  sudo systemctl restart alarm-watch; echo "감시 시작함. 기록 보기: bash $0 log" ;;
  log)    journalctl -u alarm-watch -f -n 30 -o cat ;;
  stop)   sudo systemctl stop alarm-watch; echo "감시 끔" ;;
  deploy|runaway|reset) sg docker -c "node live/inject.js $1" ;;
  status) systemctl --no-pager -l status alarm-web alarm-watch | grep -E '●|Active' ; sudo docker compose -p boutique ps --format '{{.Service}} {{.Status}}' 2>/dev/null || true ;;
  *) sed -n 2,10p "$0" ;;
esac
