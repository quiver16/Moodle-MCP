# Imagen oficial de Node 24 (incluye node:sqlite nativo)
FROM node:24-slim AS builder

WORKDIR /app

# Copiar manifiestos del monorepo
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/moodle-core/package.json packages/moodle-core/tsconfig.json ./packages/moodle-core/
COPY packages/mcp-server/package.json packages/mcp-server/tsconfig.json ./packages/mcp-server/
COPY packages/telegram-bot/package.json packages/telegram-bot/tsconfig.json ./packages/telegram-bot/

RUN npm ci

# Copiar código fuente y compilar
COPY packages/moodle-core/src ./packages/moodle-core/src
COPY packages/mcp-server/src ./packages/mcp-server/src
COPY packages/telegram-bot/src ./packages/telegram-bot/src

RUN npm run build

# Imagen final liviana para producción
FROM node:24-slim AS runner

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json ./
COPY packages/moodle-core/package.json ./packages/moodle-core/
COPY packages/mcp-server/package.json ./packages/mcp-server/
COPY packages/telegram-bot/package.json ./packages/telegram-bot/

RUN npm ci --omit=dev

COPY --from=builder /app/packages/moodle-core/dist ./packages/moodle-core/dist
COPY --from=builder /app/packages/telegram-bot/dist ./packages/telegram-bot/dist

RUN mkdir -p /app/data /app/downloads

EXPOSE 10000

CMD ["node", "packages/telegram-bot/dist/index.js"]
