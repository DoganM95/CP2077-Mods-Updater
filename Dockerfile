# One image per language, both built from scratch: no shell, no package manager, no root.
#   docker build --target go   -t mods-updater:go   .     (default)
#   docker build --target node -t mods-updater:node .

# ── Shared: the official 7-Zip (one static file; unlike Alpine's package it can read rar), certificates, folders ──
FROM alpine:3.24 AS base
ARG SEVEN_ZIP=26.06
ARG SEVEN_ZIP_SHA256=2b539cf067b2ad48e1baa5093dbaa8818b73542d1222a0ffde9dc5f2922ea62e
RUN apk add --no-cache xz ca-certificates-bundle \
    && wget -q -O /7z.tar.xz "https://github.com/ip7z/7zip/releases/download/${SEVEN_ZIP}/7z$(echo "${SEVEN_ZIP}" | tr -d .)-linux-x64.tar.xz" \
    && echo "${SEVEN_ZIP_SHA256}  /7z.tar.xz" | sha256sum -c - \
    && mkdir -p /root-fs/bin /root-fs/state /root-fs/tmp /root-fs/etc/ssl/certs \
    && xz -dc /7z.tar.xz | tar -x -C /root-fs/bin 7zzs && mv /root-fs/bin/7zzs /root-fs/bin/7zz \
    && cp /etc/ssl/certs/ca-certificates.crt /root-fs/etc/ssl/certs/ && ln -s certs/ca-certificates.crt /root-fs/etc/ssl/cert.pem \
    && chown 1000:1000 /root-fs/state && chmod 1777 /root-fs/tmp

# ── Node.js ──
FROM base AS node-files
# Only Node and the libraries it needs. The package list and Alpine's version stay: without them a vulnerability
# scanner finds nothing to check and reports a clean image
RUN apk add --no-cache --initdb --root /node-fs --keys-dir /etc/apk/keys --repositories-file /etc/apk/repositories nodejs \
    && mkdir -p /root-fs/usr/bin /root-fs/usr/lib /root-fs/lib \
    && mv /node-fs/usr/bin/node /root-fs/usr/bin/ \
    && mv /node-fs/usr/lib/*.so* /root-fs/usr/lib/ \
    && mv /node-fs/lib/*.so* /node-fs/lib/apk /root-fs/lib/ \
    && cp /etc/alpine-release /root-fs/etc/

FROM scratch AS node
COPY --from=node-files /root-fs /
COPY node/updater.js /updater.js
USER 1000:1000
ENTRYPOINT ["/usr/bin/node", "/updater.js"]

# ── Go ──
FROM golang:1-alpine AS go-build
WORKDIR /src
COPY go/go.mod go/go.sum ./
RUN go mod download
COPY go/*.go ./
RUN CGO_ENABLED=0 go vet ./... && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /updater .

FROM scratch AS go
COPY --from=base /root-fs /
COPY --from=go-build /updater /updater
USER 1000:1000
ENTRYPOINT ["/updater"]
