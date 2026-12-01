# cyrano: the server and the runtime bundle it serves, in one image.
#
#   docker build -t cyrano .
#   docker run -p 8443:8443 -v cyrano-data:/data \
#     -e CYRANO_PUBLIC_URL=https://vpn.example.com -e CYRANO_PORT=8443 \
#     -e CYRANO_HTTPS_ENABLED=true -e CYRANO_SSL_CERT=/tls/tls.crt -e CYRANO_SSL_KEY=/tls/tls.key \
#     -v /path/to/tls:/tls:ro cyrano
#
# The cookie jar lives in /data/cookies (CYRANO_COOKIE_DIR): give it a volume.

FROM node:22-bookworm-slim AS client
WORKDIR /src/ts/client
COPY ts/client/package.json ts/client/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY ts/client/ ./
RUN mkdir -p /src/go/assets && npm run build

FROM golang:1.25-bookworm AS server
WORKDIR /src/go/src
COPY go/third_party/ /src/go/third_party/
COPY go/src/go.mod go/src/go.sum ./
RUN go mod download
COPY go/src/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/cyrano ./cmd/cyrano

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --uid 10001 --home-dir /data cyrano \
    && mkdir -p /data/cookies && chown -R cyrano /data
COPY go/assets/index.html /app/assets/index.html
COPY --from=client /src/go/assets/client/ /app/assets/client/
COPY --from=server /out/cyrano /app/cyrano
ENV CYRANO_COOKIE_DIR=/data/cookies HOME=/data
USER 10001
WORKDIR /app
ENTRYPOINT ["/app/cyrano", "--assets", "/app/assets"]
