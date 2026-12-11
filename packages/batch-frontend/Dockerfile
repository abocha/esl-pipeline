# syntax=docker/dockerfile:1.7

FROM node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS build

ENV CI=true

RUN corepack enable

WORKDIR /app

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml tsconfig.base.json ./

RUN --mount=type=cache,id=pnpm-store,target=/app/.pnpm-store/v11 \
    pnpm fetch --frozen-lockfile

COPY packages ./packages

ARG VITE_CALM_STUDIO_V2=true
ENV VITE_CALM_STUDIO_V2=${VITE_CALM_STUDIO_V2}

RUN find packages -name '*.tsbuildinfo' -delete
RUN --mount=type=cache,id=pnpm-store,target=/app/.pnpm-store/v11 \
    pnpm --filter @esl-pipeline/batch-frontend... install --offline --frozen-lockfile
RUN pnpm -r --workspace-concurrency=1 --filter @esl-pipeline/batch-frontend... run build

FROM nginx:1.31.11-alpine3.24-slim@sha256:4914b6d4001f5e5b0543ff428395c5ed68f636cd0316559d5f510bc2ec07f8ca AS runtime

# The pinned nginx base still ships zlib 1.3.2-r1. Alpine 3.24 fixes CVE-2026-4738 in 1.4-r0.
RUN apk add --no-cache 'zlib>=1.4-r0'

RUN mkdir -p /tmp/nginx \
    && chown -R nginx:nginx /tmp/nginx /var/cache/nginx /usr/share/nginx/html

COPY packages/batch-frontend/nginx-rootless.conf /etc/nginx/nginx.conf
COPY packages/batch-frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build --chown=nginx:nginx /app/packages/batch-frontend/dist /usr/share/nginx/html

EXPOSE 8080

USER nginx
