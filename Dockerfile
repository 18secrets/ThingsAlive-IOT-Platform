# Multi-stage, because the image that runs in production should not carry the
# toolchain that built it. The runtime stage has no TypeScript compiler, no test
# framework and no dev dependencies — less to patch, less to exploit, and a smaller
# image to pull on every deploy.

# glibc (Debian bookworm), not Alpine, since QML1 (D46): the scheduler image must carry
# Python 3.11 for the forecaster, and Alpine now ships Python 3.14, which granite-tsfm
# does not support (QML1-SIZE). The api moves too, so both services share one base to
# patch; it costs the api +19 MB compressed and nothing else (QML1-SIZE variant C/E).
# The api never carries Python or torch: those are only in the `scheduler` stage below.

# Which image this build produces: `api` or `scheduler`. Railway's builder stopped
# honouring a service's Dockerfile Path on 2026-10-26 — it builds `Dockerfile` whatever
# the setting says — so the scheduler can no longer be told apart by filename alone. It
# is told apart by this argument, set as a variable on the scheduler service (Railway
# passes a service variable to the build when the Dockerfile declares it). BuildKit
# builds only the stages the chosen image needs, so the api build never runs the Python
# stage and the scheduler build never fetches the embedding model.
#
# Dockerfile.scheduler is this file with the default flipped, so a builder that does
# honour the path gets the scheduler without the variable. test/dockerfile-image-role
# holds the two identical apart from that one line.
ARG IMAGE_ROLE=api

# ---- build ----------------------------------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app

# Dependencies first, so a change to src/ does not re-resolve the whole tree. The
# lockfile is copied with package.json and `npm ci` is used rather than `npm install`:
# ci installs exactly what the lockfile says and fails if the two disagree, which is
# the difference between a reproducible build and one that resolves whatever was
# newest that morning.
COPY package.json package-lock.json* .npmrc ./
RUN npm ci --no-audit --no-fund

COPY tsconfig*.json ./
COPY src ./src
RUN npm run build

# ---- embedding model (QEMB1, D47) -------------------------------------------
# bge-small for the api's library search, fetched here at the profile's pinned revision
# and refused if any file's sha256 differs, so the image never downloads at runtime and
# never carries weights its embedding_profile row does not describe. Its own stage, so a
# change to src/ does not fetch 130 MB again.
FROM node:22-bookworm-slim AS model
COPY scripts/embedding/fetch-model.js /fetch-model.js
RUN node /fetch-model.js /models

# ---- api ------------------------------------------------------------------
FROM node:22-bookworm-slim AS api
WORKDIR /app
ENV NODE_ENV=production

# Production dependencies only. `npm ci --omit=dev` against the same lockfile, so the
# runtime tree is a strict subset of what the build resolved rather than a second,
# independent resolution.
# GridDB's C client, for reading raw telemetry from GridDB (D65, QGDB3-read): the same
# pinned release and check as the scheduler's below. Installed whatever the read mode;
# TELEMETRY_STORE_READ decides whether it is ever loaded, and a mode switch must not need
# an image rebuild.
ARG GRIDDB_C_CLIENT_SHA256=19c2d864d38502b5d77d276602777a4b29c99069517c35770b1598129926645a
RUN node -e "fetch('https://github.com/griddb/c_client/releases/download/v5.6.0/griddb-c-client_5.6.0_amd64.deb').then(r=>{if(!r.ok)throw new Error(r.status);return r.arrayBuffer()}).then(b=>require('fs').writeFileSync('/tmp/griddb-c-client.deb',Buffer.from(b)))" \
 && echo "${GRIDDB_C_CLIENT_SHA256}  /tmp/griddb-c-client.deb" | sha256sum -c - \
 && apt-get update && apt-get install -y --no-install-recommends /tmp/griddb-c-client.deb \
 && rm -rf /var/lib/apt/lists/* /tmp/griddb-c-client.deb

COPY package.json package-lock.json* .npmrc ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm install --no-save --omit=dev --ignore-scripts --no-audit --no-fund griddb-node-api@0.8.6 \
 && npm cache clean --force \
 && node -e "require('fs').accessSync('node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime.so.1')" \
 && rm -rf node_modules/onnxruntime-web \
           node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32
# onnxruntime-node ships its native runtime for every OS, and @huggingface/transformers
# brings the WebAssembly runtime as well; a Linux Node process loads neither. Removing
# them takes about 370 MB out of the image. The access check above fails the build,
# rather than the first search, if a future version moves the Linux binary.

COPY --from=build /app/dist ./dist
COPY --from=model /models /app/models

# Not root. A container that does not need to write to its own filesystem should not be
# able to, and the node image ships a `node` user for exactly this.
USER node

EXPOSE 8080
CMD ["node", "dist/main.js"]

# ---- scheduler (QML1, D46) --------------------------------------------------
# The api's code plus Python and the forecaster. Layer order is the point: Python, torch
# and the weights sit below the source copy, so a change under src/ rebuilds only the
# last layers (QML1-SIZE measured a warm rebuild unchanged against the api's).
FROM node:22-bookworm-slim AS scheduler
WORKDIR /app
ENV NODE_ENV=production

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 python3-venv \
 && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/venv
# The lock is the whole closure with hashes, so pip installs exactly it (--no-deps)
# rather than re-resolving; hash mode refuses an extra such as transformers[torch] that
# it resolves to a version the lock does not hold. `pip check` fails the build if the
# lock is ever missing something a package needs. CPU torch only: no CUDA wheels.
COPY python/forecast/requirements.txt /opt/forecast-requirements.txt
RUN /opt/venv/bin/pip install --no-cache-dir --no-deps --require-hashes -r /opt/forecast-requirements.txt \
 && /opt/venv/bin/pip check

# The weights, fetched once at build time at a pinned revision. At runtime the worker is
# offline: a container that downloads its model on first start makes cold start depend
# on Hugging Face. The revision and the file's sha256 must match the forecast_model row,
# or the pass refuses to run (QML1 section 2).
ARG TTM_MODEL=ibm-granite/granite-timeseries-ttm-r2
ARG TTM_REVISION=d6a79570cac0f33d526601cd3a0fc7c80a8f9a2f
RUN /opt/venv/bin/python -c "from huggingface_hub import snapshot_download; snapshot_download('${TTM_MODEL}', revision='${TTM_REVISION}', local_dir='/opt/models/ttm-r2', allow_patterns=['config.json', 'generation_config.json', 'model.safetensors'])"
ENV HF_HUB_OFFLINE=1 \
    TTM_MODEL_NAME=granite-timeseries-ttm-r2 \
    TTM_REVISION=d6a79570cac0f33d526601cd3a0fc7c80a8f9a2f \
    TTM_MODEL_DIR=/opt/models/ttm-r2 \
    FORECAST_PYTHON=/opt/venv/bin/python

# GridDB's C client, for the telemetry mirror (D65) and the read store. Fetched with node because the slim image has no curl, and pinned by sha256 so
# a replaced release asset fails the build instead of shipping. x86_64 only, like Railway.
ARG GRIDDB_C_CLIENT_SHA256=19c2d864d38502b5d77d276602777a4b29c99069517c35770b1598129926645a
RUN node -e "fetch('https://github.com/griddb/c_client/releases/download/v5.6.0/griddb-c-client_5.6.0_amd64.deb').then(r=>{if(!r.ok)throw new Error(r.status);return r.arrayBuffer()}).then(b=>require('fs').writeFileSync('/tmp/griddb-c-client.deb',Buffer.from(b)))" \
 && echo "${GRIDDB_C_CLIENT_SHA256}  /tmp/griddb-c-client.deb" | sha256sum -c - \
 && apt-get update && apt-get install -y --no-install-recommends /tmp/griddb-c-client.deb \
 && rm -rf /var/lib/apt/lists/* /tmp/griddb-c-client.deb

COPY package.json package-lock.json* .npmrc ./
# griddb-node-api (approved by name in D65) is installed here and not in package.json: it
# is a native addon for x86_64 Linux, so listing it would break `npm ci` on every ARM
# laptop. --ignore-scripts because its published package declares a node-gyp build but
# ships no binding.gyp; the prebuilt N-API binary it does ship is what loads. Before the
# prune below, because a later `npm install` would put the pruned packages back.
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm install --no-save --omit=dev --ignore-scripts --no-audit --no-fund griddb-node-api@0.8.6 \
 && npm cache clean --force \
 && rm -rf node_modules/onnxruntime-web \
           node_modules/onnxruntime-node/bin/napi-v6/darwin node_modules/onnxruntime-node/bin/napi-v6/win32
# The same prune as the api's: the scheduler never embeds (QEMB1), and these are
# runtimes for other operating systems and for browsers. The embedding model is not copied.
COPY --from=build /app/dist ./dist
COPY python/forecast/infer.py ./python/forecast/infer.py

USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]

# ---- the image ------------------------------------------------------------
# Last, so it is what a build with no --target produces: the stage IMAGE_ROLE names.
FROM ${IMAGE_ROLE}
