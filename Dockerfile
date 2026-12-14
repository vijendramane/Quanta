# syntax=docker/dockerfile:1
# Quanta Cloud: the server and the Console in one image.
#
#   docker build -t quanta .
#   docker run -p 8080:8080 -v quanta-data:/data quanta
#
# Configure with QUANTA_* environment variables or a TOML file mounted at /etc/quanta/quanta.toml
# (see deploy/quanta.example.toml). Data lives in /data: mount a volume there.

ARG RUST_VERSION=1
ARG NODE_VERSION=22

# ---- Console (static files) ----
FROM node:${NODE_VERSION}-bookworm-slim AS console
WORKDIR /src/apps/console
COPY apps/console/package.json apps/console/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY apps/console/ ./
RUN npm run build

# ---- Server ----
FROM rust:${RUST_VERSION}-bookworm AS server
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p quanta-server \
 && cp target/release/quanta-server /usr/local/bin/quanta-server

# ---- Runtime ----
FROM debian:bookworm-slim
# CA certificates (for SMTP, OAuth and embedding APIs over TLS) come from the build stage.
COPY --from=server /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN useradd --system --uid 10001 --home-dir /data --shell /usr/sbin/nologin quanta \
 && mkdir -p /data /backups /etc/quanta \
 && chown quanta:quanta /data /backups
COPY --from=server /usr/local/bin/quanta-server /usr/local/bin/quanta-server
COPY --from=console /src/apps/console/dist /app/console
ENV QUANTA_SERVER__BIND=0.0.0.0:8080 \
    QUANTA_STORAGE__DATA_DIR=/data \
    QUANTA_SERVER__CONSOLE_DIR=/app/console \
    QUANTA_LOG__FORMAT=json \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
USER quanta
WORKDIR /data
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["quanta-server", "healthcheck"]
ENTRYPOINT ["quanta-server"]
CMD ["serve"]
