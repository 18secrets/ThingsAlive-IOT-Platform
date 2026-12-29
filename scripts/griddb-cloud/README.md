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

Not checked yet: anything native against Cloud, and the Enterprise library.
