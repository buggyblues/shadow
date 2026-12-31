ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS build
WORKDIR /opt/shadow
ENV CI=true
RUN npm install -g --no-fund --no-audit pnpm@10.19.0
COPY deps/ ./
RUN pnpm --filter @shadowob/server install --prod --frozen-lockfile --ignore-scripts

FROM ${NODE_IMAGE}
WORKDIR /opt/shadow
COPY --from=build /opt/shadow/node_modules ./node_modules
COPY --from=build /opt/shadow/apps/server/node_modules ./apps/server/node_modules
WORKDIR /opt/shadow/apps/server
COPY deps/apps/server/package.json ./
COPY runtime/ ./
USER node
ENV NODE_ENV=production MIGRATIONS_DIR=/opt/shadow/apps/server/migrations SHADOW_ACCOUNT_BIND=0.0.0.0
EXPOSE 3000
CMD ["node","platform-api.js"]
