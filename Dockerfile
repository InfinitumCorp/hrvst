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
COPY third_party ./third_party
COPY src ./src
COPY scripts ./scripts

# A place for the data file to live on a mounted volume, writable by the run-as user.
# A named volume mounted here inherits this ownership, so HRVST_DATA_FILE=/data/... works.
RUN mkdir -p /data && chown node:node /data
# Without -v, Docker still keeps /data in a volume of its own, so a redeploy of the container keeps it.
VOLUME /data

# Run as the unprivileged user the base image ships.
USER node

# HRVST_API_TOKEN must be provided at run time, or the server refuses to start
# (set HRVST_ALLOW_OPEN=1 only for local development). Data persists when
# HRVST_DATA_FILE points at a mounted volume.
EXPOSE 7340
ENV PORT=7340
# Kept on the /data volume by default, so a deployment that forgets to set it does not lose the board.
ENV HRVST_DATA_FILE=/data/hrvst.json
# The image is the commercial product. A MIL deployment sets HRVST_EDITION=mil and
# HRVST_MIL_DATA_FILE at run time (see docs/mil.md). Do not bake either into the image.

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||7340)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "--experimental-strip-types", "src/server.ts"]
