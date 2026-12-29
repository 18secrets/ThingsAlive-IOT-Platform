# The GridDB Cloud probe: griddb-node-api rebuilt so it accepts connectionRoute and sslMode,
# which the published 0.8.6 silently ignores. Throwaway: nothing the platform runs uses it.
# x86_64 only, as GridDB's C client is.
FROM --platform=linux/amd64 node:22-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends rpm2cpio cpio && rm -rf /var/lib/apt/lists/*

# The Community client, the same pinned release as the platform's Dockerfile. It provides
# the build's libgridstore, and is what runs when no Enterprise library is supplied.
ARG GRIDDB_C_CLIENT_SHA256=19c2d864d38502b5d77d276602777a4b29c99069517c35770b1598129926645a
RUN curl -fsSL -o /tmp/c.deb https://github.com/griddb/c_client/releases/download/v5.6.0/griddb-c-client_5.6.0_amd64.deb \
 && echo "${GRIDDB_C_CLIENT_SHA256}  /tmp/c.deb" | sha256sum -c - \
 && apt-get install -y /tmp/c.deb && rm /tmp/c.deb

# Built from GridDB's own source at a fixed commit, because the npm package ships only a
# binary. Rebuilt on every change of the patch, and never published.
ARG NODE_API_COMMIT=511bfde4b996beb80f7d91d7e5a6d404c412b489
ARG NODE_API_SHA256=1742b10a7196d422221d7cd0f74d8345f1113e4fd9fd4f6ae5cf9aa56c9c91e6
WORKDIR /probe/node_modules/griddb-node-api
COPY node-api-cloud.patch /tmp/
RUN curl -fsSL -o /tmp/n.tgz https://github.com/griddb/node-api/archive/${NODE_API_COMMIT}.tar.gz \
 && echo "${NODE_API_SHA256}  /tmp/n.tgz" | sha256sum -c - \
 && tar xzf /tmp/n.tgz --strip-components=1 && patch -p1 < /tmp/node-api-cloud.patch \
 && npm install --no-audit --no-fund --ignore-scripts node-addon-api@8.5.0 \
 && npx --yes node-gyp@11.5.0 rebuild

# The Enterprise C library, when its RPM has been put in ee-lib/. libgridstore_advanced is
# what adds TLS and the https provider. /opt/ee comes first on the library path.
COPY ee-lib/ /tmp/ee-lib/
# Only the real files are taken: the RPM's own links are absolute and point outside /opt/ee.
RUN set -e; mkdir -p /opt/ee/rpm; cd /opt/ee/rpm; \
    for f in $(find /tmp/ee-lib -name '*c-lib*.rpm'); do rpm2cpio "$f" | cpio -idm --quiet; done; \
    for l in libgridstore libgridstore_advanced; do \
      f=$(find /opt/ee/rpm -type f -name "$l.so.0.*" | head -1); \
      if [ -n "$f" ]; then cp "$f" /opt/ee/$l.so.0; ln -s $l.so.0 /opt/ee/$l.so; fi; \
    done
ENV LD_LIBRARY_PATH=/opt/ee:/usr/lib/x86_64-linux-gnu
WORKDIR /probe
COPY probe.js fleet.js ./
CMD ["node", "probe.js"]
