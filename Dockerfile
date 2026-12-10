FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
RUN npm install -g pnpm@11.17.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN --mount=type=cache,id=hikyaku-pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile --store-dir=/pnpm/store

FROM dependencies AS shared-build
COPY tsconfig.base.json ./
COPY packages/shared ./packages/shared
RUN pnpm --filter @hikyaku/shared build

FROM shared-build AS backend-build
COPY apps/api ./apps/api
COPY apps/worker ./apps/worker
RUN pnpm --filter @hikyaku/api --filter @hikyaku/worker build

FROM shared-build AS web-build
COPY apps/web ./apps/web
COPY docs/openapi.yaml ./docs/openapi.yaml
ENV VITE_API_URL=""
RUN pnpm --filter @hikyaku/web build

FROM caddy:2-alpine AS web
COPY --from=web-build /app/apps/web/dist /srv
COPY deploy/Caddyfile /etc/caddy/Caddyfile

FROM dependencies AS production-dependencies
ENV CI=true
RUN --mount=type=cache,id=hikyaku-pnpm-store,target=/pnpm/store \
    rm -rf node_modules apps/*/node_modules packages/*/node_modules && \
    pnpm install --prod --filter @hikyaku/api... --filter @hikyaku/worker... --frozen-lockfile --prefer-offline --store-dir=/pnpm/store

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ARG BUILD_REVISION=
ENV BUILD_REVISION=$BUILD_REVISION
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=production-dependencies /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=production-dependencies /app/apps/worker/node_modules ./apps/worker/node_modules
COPY --from=production-dependencies /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=backend-build /app/package.json ./package.json
COPY --from=backend-build /app/apps/api/package.json ./apps/api/package.json
COPY --from=backend-build /app/apps/worker/package.json ./apps/worker/package.json
COPY --from=backend-build /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=backend-build /app/apps/api/dist ./apps/api/dist
COPY --from=backend-build /app/apps/api/drizzle ./apps/api/drizzle
COPY --from=backend-build /app/apps/worker/dist ./apps/worker/dist
COPY --from=backend-build /app/packages/shared/dist ./packages/shared/dist
USER node
CMD ["node", "apps/api/dist/index.js"]
