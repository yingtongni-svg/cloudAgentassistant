FROM node:24-bookworm-slim
ARG CODEX_VERSION=0.174.0
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 ripgrep bubblewrap tini \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global "@openai/codex@${CODEX_VERSION}" \
    && mkdir -p /data && chown node:node /data
WORKDIR /app
COPY --chown=root:root package.json ./
COPY --chown=root:root server/ ./server/
COPY --chown=root:root web/ ./web/
ENV DATA_DIR=/data HOST=0.0.0.0 PORT=4173
USER node
EXPOSE 4173
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["node","server/index.js"]
