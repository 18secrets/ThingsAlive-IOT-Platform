# The bench runner: Node plus the GridDB C client, which ships for x86_64 only.
# Pinned to the server's version (the griddb/griddb image is 5.6.0) so a client/server
# mismatch never shows up as a benchmark number.
FROM --platform=linux/amd64 node:22-bookworm
ARG GRIDDB_CLIENT=5.6.0
RUN curl -fsSL -o /tmp/c.deb \
      https://github.com/griddb/c_client/releases/download/v${GRIDDB_CLIENT}/griddb-c-client_${GRIDDB_CLIENT}_amd64.deb \
 && apt-get install -y /tmp/c.deb && rm /tmp/c.deb
ENV LIBRARY_PATH=/usr/lib/x86_64-linux-gnu LD_LIBRARY_PATH=/usr/lib/x86_64-linux-gnu
WORKDIR /bench
COPY package.json package-lock.json* ./
# griddb-node-api declares a native build but does not publish binding.gyp, so the
# build always fails; it ships a prebuilt N-API griddb.node, which is what we load.
RUN npm install --no-audit --no-fund --ignore-scripts
COPY *.js ./
# Railway runs the image with no command of its own; compose's `run` overrides this.
CMD ["node", "pdm-load.js"]
