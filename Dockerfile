# One process: API + indexer + dashboard. SQLite lives in /data (mount a volume to keep history).
FROM node:22-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN node scripts/build-docs.mjs && npx vite build --config web/vite.config.ts

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8787 SHADOWFORK_DB=/data/shadowfork.db
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/web/dist ./web/dist
COPY src ./src
COPY policies ./policies
COPY fixtures ./fixtures
COPY docs/verification ./docs/verification
COPY tsconfig.json ./
EXPOSE 8787
CMD ["npx", "tsx", "src/server/main.ts"]
