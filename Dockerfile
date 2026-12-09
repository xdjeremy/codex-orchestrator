# syntax=docker/dockerfile:1
FROM node:24-trixie-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM build AS smoke
COPY scripts/live-smoke.mjs ./scripts/live-smoke.mjs
USER node
ENTRYPOINT ["node", "scripts/live-smoke.mjs"]

FROM build AS dependencies
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:24-trixie-slim AS api
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY migrations ./migrations
COPY deploy/pair-project.html ./deploy/pair-project.html
RUN install -d -m 0700 -o node -g node /var/lib/orchestrator/artifacts
USER node
EXPOSE 8080 8787
CMD ["node", "dist/api.js"]

FROM api AS worker
USER root
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global --no-audit --no-fund @openai/codex@0.175.0 \
    && codex --version \
    && npm cache clean --force \
    && install -d -m 0700 -o node -g node /home/node/.codex \
    && printf '%s\n' 'cli_auth_credentials_store = "file"' > /home/node/.codex/config.toml \
    && chown node:node /home/node/.codex/config.toml \
    && chmod 0600 /home/node/.codex/config.toml
ENV CODEX_HOME=/home/node/.codex
USER node
CMD ["node", "dist/worker.js"]
