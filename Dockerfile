# ============================================================================
# Stage 1: Build TypeScript (Pure JS/TS — Zero Native C++ Compilation Needed)
# ============================================================================
FROM node:24-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Prune devDependencies for lean production image
RUN npm prune --omit=dev

# ============================================================================
# Stage 2: Production Runtime (Node.js 24 with built-in node:sqlite)
# ============================================================================
FROM node:24-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production

# Create non-root user and persistent data directory
RUN addgroup -S thoth && adduser -S thoth -G thoth \
    && mkdir -p /app/data \
    && chown -R thoth:thoth /app

COPY --from=builder --chown=thoth:thoth /app/package.json ./package.json
COPY --from=builder --chown=thoth:thoth /app/node_modules ./node_modules
COPY --from=builder --chown=thoth:thoth /app/dist ./dist
COPY --chown=thoth:thoth prompts ./prompts

USER thoth

VOLUME ["/app/data"]

CMD ["node", "dist/index.js"]
