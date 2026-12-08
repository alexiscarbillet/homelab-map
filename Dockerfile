FROM node:24@sha256:9a870218441ce75f25e49dff2ab2a8eefd47004b77da810b4b51986adf4cffcc AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM node:24-alpine@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54 AS runtime

ENV NODE_ENV=production \
    PORT=8080 \
    DB_PATH=/data/map.db \
    TMPDIR=/tmp

WORKDIR /app

# Runtime dependencies: OpenTelemetry tracing (tracing.mjs).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=1000:1000 server.js tracing.mjs ./
COPY --chown=1000:1000 src/app.js src/database.js src/identity.js ./src/
COPY --chown=1000:1000 scripts/checkpoint.js ./scripts/checkpoint.js
COPY --chown=1000:1000 data/catalog.json ./data/catalog.json
COPY --from=build --chown=1000:1000 /app/dist ./dist

# Runtime needs only node: drop npm/npx/corepack/yarn (their bundled packages, e.g. node-tar,
# were the Trivy HIGH findings) and apply Alpine security updates. Admin scripts run with node,
# e.g. `node scripts/manage-user.js` instead of `npm run user`.
RUN apk upgrade --no-cache \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg

RUN mkdir -p /data /tmp \
    && chown 1000:1000 /data /tmp \
    && chmod 0755 /app /app/data /app/dist

USER 1000:1000

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# tracing.mjs is a no-op unless OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is set (Helm chart).
CMD ["node", "--import", "./tracing.mjs", "server.js"]
