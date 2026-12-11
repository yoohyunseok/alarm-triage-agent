#!/usr/bin/env bash
# 실제 환경(Online Boutique 축소판) 이미지 만들기. Linux + Docker + Go + Node 22 필요 (Python 패키지는 Docker 안에서 받음).
# 구글 공식 이미지 저장소를 못 쓰는 환경이라 소스에서 직접 빌드한다. (원본: GoogleCloudPlatform/microservices-demo)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
W=${WORK:-/tmp/ob-build}; mkdir -p "$W"; cd "$W"
[ -d ob ] || git clone --depth 1 https://github.com/GoogleCloudPlatform/microservices-demo ob
S=$W/ob/src; I=$W/images; rm -rf "$I"; mkdir -p "$I"
gobuild(){ (cd "$S/$1" && CGO_ENABLED=0 go build -o "$I/$2/app" .); printf 'FROM debian:bookworm-slim\nWORKDIR /app\nCOPY . .\nENTRYPOINT ["/app/app"]\n' > "$I/$2/Dockerfile"; }
for s in frontend productcatalogservice shippingservice checkoutservice; do mkdir -p "$I/$s"; gobuild $s $s; done
cp -r "$S/frontend/templates" "$S/frontend/static" "$I/frontend/"; cp "$S/productcatalogservice/products.json" "$I/productcatalogservice/"
# checkout v2 = '나쁜 배포' (주문마다 2초 지연)
rm -rf "$W/checkout_v2"; cp -r "$S/checkoutservice" "$W/checkout_v2"; (cd "$W/checkout_v2" && patch -p0 main.go < "$HERE/patches/checkout_v2.diff")
mkdir -p "$I/checkoutservice_v2"; (cd "$W/checkout_v2" && CGO_ENABLED=0 go build -o "$I/checkoutservice_v2/app" .); cp "$I/checkoutservice/Dockerfile" "$I/checkoutservice_v2/"
# Node 서비스 (IPv6가 없는 환경이라 0.0.0.0으로 바인딩)
for s in currencyservice paymentservice; do cp -r "$S/$s" "$I/$s"; rm -f "$I/$s/.dockerignore" "$I/$s/Dockerfile"; (cd "$I/$s" && npm ci --omit=dev); sed -i 's/`\[::\]:/`0.0.0.0:/' "$I/$s/server.js"; done
printf 'FROM node:22-bookworm-slim\nWORKDIR /app\nCOPY . .\nENTRYPOINT ["node","server.js"]\n' > "$I/currencyservice/Dockerfile"
printf 'FROM node:22-bookworm-slim\nWORKDIR /app\nCOPY . .\nENTRYPOINT ["node","index.js"]\n' > "$I/paymentservice/Dockerfile"
# Python 이메일 서비스
cp -r "$S/emailservice" "$I/emailservice"; rm -f "$I/emailservice/Dockerfile" "$I/emailservice/.dockerignore"
# 서비스 이미지와 같은 Python 3.13으로 받아야 grpcio 같은 컴파일된 패키지가 맞는다
docker run --rm --network host --user "$(id -u):$(id -g)" -e HOME=/tmp -e HTTPS_PROXY="${HTTPS_PROXY:-}" -v "$I/emailservice":/w python:3.13-slim pip install -q --root-user-action=ignore --target /w/deps grpcio==1.76.0 grpcio-health-checking==1.76.0 grpcio-status==1.76.0 jinja2 python-json-logger google-api-core google-auth opentelemetry-api==1.39.1 opentelemetry-sdk==1.39.1 opentelemetry-instrumentation-grpc==0.60b1 opentelemetry-exporter-otlp-proto-grpc==1.39.1 protobuf==6.33.5
printf 'FROM python:3.13-slim\nWORKDIR /app\nCOPY . .\nENV PYTHONPATH=/app/deps PYTHONUNBUFFERED=1\nENTRYPOINT ["python","email_server.py"]\n' > "$I/emailservice/Dockerfile"
for s in frontend productcatalogservice shippingservice currencyservice paymentservice emailservice checkoutservice; do docker build -q -t ob/$s:v1 "$I/$s"; done
docker build -q -t ob/checkoutservice:v2 "$I/checkoutservice_v2"
# cart (.NET): SDK 이미지 안에서 빌드 (프록시 환경이면 HTTPS_PROXY와 CA 인증서를 넘김)
cd "$S/cartservice/src"
cat > Dockerfile.local <<'DF'
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS builder
ARG HTTPS_PROXY
COPY proxyca.crt* /usr/local/share/ca-certificates/
RUN update-ca-certificates
WORKDIR /app
COPY cartservice.csproj .
RUN dotnet restore cartservice.csproj -a amd64
COPY . .
RUN dotnet publish cartservice.csproj -p:PublishSingleFile=true -a amd64 --self-contained true -c release -o /cartservice
FROM mcr.microsoft.com/dotnet/runtime-deps:10.0
WORKDIR /app
COPY --from=builder /cartservice .
ENV DOTNET_EnableDiagnostics=0 ASPNETCORE_HTTP_PORTS=7070
ENTRYPOINT ["/app/cartservice"]
DF
[ -n "${CA_FILE:-}" ] && cp "$CA_FILE" proxyca.crt || true
docker build --network host --build-arg HTTPS_PROXY="${HTTPS_PROXY:-}" -f Dockerfile.local -t ob/cartservice:v1 .
docker pull -q redis:7-alpine; docker pull -q jaegertracing/all-in-one:1.62.0; docker pull -q envoyproxy/envoy:v1.33-latest
echo "완료. 실행: cd $HERE && docker compose up -d"
