# VibeShare node image: runs any node type.
#   docker run -p 7701:7701 -v vibeshare-provider-data:/data ghcr.io/mabzgamesstudio/vibeshare provider --public-url https://cdn.example.org
# Debian/glibc supports native FFmpeg and the NodeAV fallback codecs.
#
# Persistence: VIBESHARE_HOME is /data, so the node defaults to /data/provider for
# `provider` and /data/algorithm for `algorithm`. Every persistent file (identity,
# admin token, config, ledger, payments, registry, content index, blobs, traces, …)
# is under that directory. A new image/container must be started with the SAME
# volume mounted at /data: never remove or recreate the volume to "upgrade".
# See docs/DEPLOYMENT.md and docker-compose.yml. Use the named volumes below rather
# than an anonymous one:
#   docker run -d --name vibeshare-provider \
#     -p 7701:7701 -v vibeshare-provider-data:/data \
#     ghcr.io/mabzgamesstudio/vibeshare:<release-tag> provider --public-url https://cdn.example.org
ARG NODE_IMAGE=node:22

FROM ${NODE_IMAGE} AS build
WORKDIR /src

COPY package.json package-lock.json ./
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

RUN npm ci
COPY gui/package.json gui/package-lock.json ./gui/
RUN npm --prefix gui ci
COPY tsconfig.json ./
COPY src ./src
COPY gui ./gui
COPY scripts ./scripts
RUN npm run build

FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    VIBESHARE_HOME=/data
# All writes go to /data (provider: /data/provider, algorithm: /data/algorithm).
STOPSIGNAL SIGTERM
WORKDIR /app
COPY package.json package-lock.json ./
COPY --from=build /src/dist ./dist
COPY --from=build /src/gui/dist ./gui/dist
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && npm ci --omit=dev \
    && mkdir -p /data \
    && chown node:node /data
USER node
# Keep this volume mounted across every image pull/rebuild; it is the node's state.
VOLUME /data
EXPOSE 7700 7701 7702
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["provider"]
