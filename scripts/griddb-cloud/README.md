# GridDB Cloud connection probe

Step 1 of trying GridDB Cloud: can Node reach it over the public route, and how fast is it?
Nothing here is used by the platform. The live images still install the published client.

## Why a patched client

The published `griddb-node-api` 0.8.6 reads a fixed list of settings and silently ignores
`connectionRoute` and `sslMode`, which GridDB's Cloud examples set for public access.
`node-api-cloud.patch` adds both. It also fixes a crash: when the C client refused a
connection setting, the published binary aborted the whole Node process instead of throwing.

## What it needs

1. The Enterprise C library RPM (`griddb-ee-c-lib-*.x86_64.rpm`) from the Cloud portal's
   "GridDB Cloud Library and Plugin download", put in `ee-lib/`. It is git-ignored. With the
   Community library the https provider is refused: `123002 HTTPS Provider not available`.
2. The **external** notification provider URL, from the cluster's Overview page.
3. This machine's public IP in the portal under Network Access, **GridDB Access**. The
   WebAPI Access list is a separate one.

## Running it

    docker build --platform linux/amd64 -t ta2-griddb-cloud-probe .
    docker run --rm --init --env-file <a file outside the repo> ta2-griddb-cloud-probe

The env file, one per line and without quotes:

    GRIDDB_NOTIFICATION_PROVIDER=
    GRIDDB_CLUSTER_NAME=
    GRIDDB_DATABASE=
    GRIDDB_USERNAME=
    GRIDDB_PASSWORD=
    GRIDDB_CONNECTION_ROUTE=PUBLIC
    GRIDDB_SSL_MODE=PREFERRED

`GRIDDB_NOTIFICATION_MEMBER=<ip>:10001` in place of the provider runs it against an ordinary
GridDB. It creates containers named `ta2_probe_<time>...` and drops them.
`PROBE_FLEET` (30) is how many it writes to at once.

## Checked so far (29 Dec 2026)

Against a local GridDB 5.6.0 CE, with the Community library:

| Client | Settings | Result |
|---|---|---|
| Patched | none, and `connectionRoute=PUBLIC` | 5,020 readings written, read back, counted |
| Patched | `sslMode=PREFERRED` | refused with an error (140005), so the setting arrives |
| Published | both | connects as if neither were set |
| Published | https provider | Node aborts (exit 134) |
| Patched | https provider | throws `123002`, Node carries on |

## Against GridDB Cloud (29 Dec 2026)

From a laptop in India to the Singapore instance (TCP round trip 80-90 ms), with the
Enterprise C library 6.0.0 and the patched client. x86_64 is emulated on that laptop; the
native times below are dominated by the network.

| Native client | Time |
|---|---|
| Container lookup | 139 ms |
| Write 1 reading / 1,000 readings to one container | 276 / 346 ms |
| 30 containers, one at a time | 8.7 s |
| 30 containers, one `multiPut` | 10.1 s |
| 30 containers, one `multiPut` without the binding's lookups | 6.7 s |

| Web API (`webapi.mjs`) | Time |
|---|---|
| 30 containers, 30 parallel requests, 1 or 30 readings each | 266 ms |
| 30 containers, one `PUT /containers/rows` | 325 ms (one run) |

**Every native call blocks Node.** During ten lookups (1,375 ms) a 5 ms timer ran 0 times. The
source has no async worker, and neither does the published binary (no `napi_create_async_work`).

Not checked: any of this from Railway (about 220 ms per round trip to Singapore), Web API
reads, and how requests are counted against 10,000 per 10 minutes.
