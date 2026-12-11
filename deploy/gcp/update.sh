#!/usr/bin/env bash
# 새 코드 zip을 SSH 창의 '파일 업로드'로 올린 뒤 실행: bash ~/alarm-agent/deploy/gcp/update.sh ~/alarm-agent.zip
# .env와 data/audit.jsonl·data/state(기록)는 그대로 두고 코드만 바꾼다.
set -euo pipefail
ZIP=${1:-$HOME/alarm-agent.zip}
APP=$(cd "$(dirname "$0")/../.." && pwd)
T=$(mktemp -d); unzip -q "$ZIP" -d "$T"
SRC="$T/alarm-agent"; [ -d "$SRC" ] || SRC="$T"
rm -f "$SRC/.env"
cp -r "$SRC/." "$APP/"
rm -rf "$T"
sudo systemctl restart alarm-web
echo "업데이트 완료: $(grep '^PUBLIC_BASE_URL=' "$APP/.env" | cut -d= -f2-)"
