# Multi-stage static build for Prunelle documentation.
# Build from the repository root:
#   docker build -f docs/Dockerfile --build-arg SITE_URL=https://prunelle.kaynooo.fr -t prunelle-docs .

FROM oven/bun:1.4.5-alpine AS builder
RUN apk add --no-cache imagemagick imagemagick-webp imagemagick-heic imagemagick-svg ttf-freefont

WORKDIR /repo
COPY package.json bun.lock ./
# The root `prepare` script builds the editor plugin with it.
COPY scripts/build-ts-plugin.ts ./scripts/
COPY packages ./packages
COPY llms.txt ./
COPY docs ./docs

# Each release changes packages/, so both installs rerun: the cache keeps them from downloading every package again.
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile --silent
WORKDIR /repo/docs
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile --silent

ARG SITE_URL=https://prunelle.kaynooo.fr
ENV SITE_URL=${SITE_URL}
RUN bun run build

FROM caddy:2.11.6-alpine@sha256:d44355d3c2149dc580ce2cac735955d1c08d3d00882c30489c241aa51a5c10d9
COPY docs/Caddyfile /etc/caddy/Caddyfile
COPY --from=builder /repo/docs/dist /srv

# The binary's cap_net_bind_service is not needed on 8080, and an exec under no-new-privileges with every capability dropped refuses it.
RUN setcap -r /usr/bin/caddy
# Caddy keeps its state under /tmp, the only folder the read-only container can write.
ENV XDG_CONFIG_HOME=/tmp/caddy/config XDG_DATA_HOME=/tmp/caddy/data
USER 65534:65534
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s \
  CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1
