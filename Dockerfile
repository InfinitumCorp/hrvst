# [HRVST] — personal data exchange. Runs the TypeScript server directly on Node's
# native type stripping (node >=22.18); there is no compile step.
FROM node:22.18-alpine

ENV NODE_ENV=production
WORKDIR /app

# Install dependencies first for layer caching. Only dev type deps exist; the server
# itself has no runtime dependencies beyond Node.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund

# Application source.
COPY tsconfig.json geo.lock.json ./
COPY src ./src
COPY scripts ./scripts

# Run as the unprivileged user the base image ships.
USER node

# HRVST_API_TOKEN must be provided at run time, or the server refuses to start
# (set HRVST_ALLOW_OPEN=1 only for local development). Data persists when
# HRVST_DATA_FILE points at a mounted volume.
EXPOSE 7340
ENV PORT=7340

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7340)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--experimental-strip-types", "src/server.ts"]
