# homelab-map

A private travel atlas for two travelers: rotate a self-hosted 3D globe,
mark the first-level regions you have visited, and compare solo and shared travel.

## What is included

- Interactive WebGL globe of first-level (Admin-1) regions with hover labels,
  zoom, touch support, and keyboard-accessible search. Select a region to see its
  name and add it for either traveler or both. "Stop rotation" / "Resume rotation"
  is remembered per browser; the globe starts still when the system asks for
  reduced motion.
- The globe stays smooth with 4,564 regions because the land is painted once as a
  texture and the borders are two line sets; only visited and selected regions are
  3D shapes. `src/geometry.js` finds the region under a point.
- Natural Earth boundaries bundled in the app as simplified TopoJSON. The
  app makes no map-tile, geocoding, font, or map-API requests to third parties.
- Per-place traveler attribution, optional visit date and notes, with changes
  saved to SQLite.
- Two travelers, created with the database as "User 1" and "User 2". Rename
  yourself with the "Edit names" button; the names are stored in SQLite. The code
  and repository contain no personal names.
- An "Add a region" form (choose a country, then one of its regions, either
  traveler or both, optional date) and a visited list, folded at first and
  then folded by country, to filter, change who visited, or remove a region. Adding never removes a
  traveler: adding User 2 to a User 1 region makes it shared.
- Each traveler changes only their own things, and the server checks it
  (`src/permissions.js`). `PEOPLE="alice,bob"` links certificate names to the
  travelers: alice is user 1, bob is user 2. Alice adds and removes regions for
  herself or for both, and renames only herself. On a region bob added she can only
  add or remove herself, not change its date, its notes or bob's mark. Anybody else
  can only look.
- Countries are not marked themselves: a country counts as visited by a traveler
  once one of its regions is. Marks made on whole countries by older versions are
  kept, still count, and can be removed from the list.
- "Countries" above the globe switches to a read-only view of the countries where
  at least one region is visited, colored by who has been there. Selecting one
  lists its visited regions and opens them; a whole country cannot be added, and
  the API refuses it too. The globe always starts on "Regions".
- Country, region, traveler, shared/solo, and continent statistics.
- HTTP health checks, Prometheus metrics, structured JSON request logs, a
  non-root container, and a shared-chart GitOps deployment.

## Boundary data

The bundle uses Natural Earth 5.1.1 1:10m Admin-0 Countries and Admin-1 States,
Provinces datasets. Natural Earth describes the Admin-1 dataset as containing
over 4,500 divisions; this release contains 4,596, shown as **4,564 regions**, and
**258 Admin-0 features**. The requested 4,364 count is from a different/older data
baseline. The application uses the actual bundled counts for its denominators
and percentages rather than dropping current boundaries to match that older
number.

The Admin-0 source includes nine remote island groups whose continent value is
`Seven seas (open ocean)`. They are assigned to a geographic continent in
`scripts/build-map-data.js` so all places can appear in the seven-continent
statistics. Region continent values are joined from their Natural Earth
Admin-0 parent.

Natural Earth splits London into 32 boroughs and the City. The build merges them
into one "London" region, and the server moves visits saved on a borough to it at
startup, listing each borough with its date and notes in the merged notes.

Natural Earth data is public domain. The build downloads the official archives
and simplifies the shapes while retaining topology and small polygons:

```sh
npm ci
npm run build:data
```

The generated assets are committed under `public/data/`; their `.gz` siblings
are served with HTTP content encoding. Original source archives and
intermediate GeoJSON are ignored by Git.

## Run locally

Requires Node.js 24 or newer. No runtime npm package is needed by the server;
the frontend and GIS build tools are development dependencies.

In the homelab, Traefik checks the household client certificate and passes its
name (CN) and role (OU) to the app; `src/identity.js` (the same file in every
homelab app) reads them only when `IDENTITY_REQUIRED=true`. Every `/api/` route
then answers 401 without a personal certificate. It is one shared household
atlas: admin and members have the same rights (the app has no admin-only
feature), each over their own visits. Locally, pretend to be someone instead:

```sh
npm ci
npm run build
PEOPLE=alice,bob DEV_IDENTITY=member:alice npm start
```

Open [http://localhost:8080](http://localhost:8080). For frontend development,
run `npm run dev` and `npm start` in separate terminals. Vite proxies API
requests to the Node server on port 8080.

Run `npm test` for persistence, attribution, statistics, validation, and
metrics tests. `npm run check` checks the JavaScript modules.

## Storage, API, and metrics

The server stores place metadata and visit records in `/data/map.db` by
default. SQLite uses WAL mode; set `DB_PATH` locally to select another file.
On shutdown the server checkpoints the WAL, and Kubernetes runs
`scripts/checkpoint.js` as a `preStop` hook before terminating the container.
The map PVC is ReadWriteOnce.

The API is intentionally small:

- `GET /healthz` — database-backed health check.
- `GET /api/me` — the person and role from the certificate, and which traveler they are.
- `GET /api/visits` — current visit attribution.
- `GET /api/stats?user=user1|user2|both|combined` — counts and percentages.
- `GET /api/travelers` — the two travelers' display names, `{ "user1": "User 1", "user2": "User 2" }`
  until renamed.
- `PUT /api/travelers/:id` — rename yourself: `{ "name": "…" }` (1–40 characters).
- `PUT /api/visits/:placeId` — save `{ "user1": boolean, "user2": boolean,
  "visitedOn": "YYYY-MM-DD" | null, "notes": string }`. Regions only: a country id
  answers 400 unless an older version already marked that country.
- `GET /metrics` — Prometheus request/error/latency, SQLite file/WAL health,
  visited country/region gauges by traveler and continent, and
  `homelab_authz_denied_total`. With `METRICS_PORT` set, it is served only on
  that port (the user port answers 404).

Unmarking both travelers removes the visit record. Dates and notes belong to
the place record and are shared; they are not separately attributed per
traveler. Logs contain route, status, and duration, never notes or request
bodies.

## Container and GitOps

The Docker image runs as UID/GID `1000:1000` and listens on port 8080. The
shared chart configures a read-only root filesystem, a writable `/tmp`
`emptyDir`, the SQLite PVC, Recreate updates, probes, a Cert-Manager
certificate, a standard Kubernetes Ingress with Traefik mTLS, and a
VictoriaMetrics `VMServiceScrape`.

The Argo CD Application is in `homelab-gitops/apps/map/`; its chart and
namespace baseline are in `homelab-gitops`. The root apps directory excludes
`values.yaml` so it does not try to apply Helm values as Kubernetes manifests.
The map-scoped Cilium policy permits Traefik ingress, VictoriaMetrics scrapes,
node health probes, and cluster DNS only. The homepage links to
`https://map.lab.internal`.

Before deploying, ensure the cluster has:

- The existing `lab-internal-ca-issuer`, `mtls-strict` TLSOption, Traefik
  Ingress provider, and VictoriaMetrics `VMServiceScrape` CRD.
- A `ghcr-pull-secret` in namespace `apps` for the private GHCR image.
- Argo CD Image Updater pushing tag updates to homelab-gitops with its own write deploy key.

The map PVC is labeled for the homelab Restic convention, and the application
checkpoints SQLite on shutdown. The current homelab-gitops checkout does not
contain a nightly Restic backup job or its repository/password configuration,
so those backups are **not active yet**. Add the PVC to the established backup
job (or create that infrastructure) before treating the database as backed up.

The application has no login layer. Keep it behind the trusted homelab network
and the configured Traefik mTLS client-certificate requirement.

## Tracing

The image starts with `node --import ./tracing.mjs server.js`. `tracing.mjs` (the same file in
every homelab app) loads OpenTelemetry only when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set,
which the `homelab-app` chart does (`tracing.enabled`, on by default). It then traces every
incoming request except `/healthz` and `/metrics` as a child of Traefik's span, and every outgoing
`fetch()`, and sends the spans to VictoriaTraces (OTLP/protobuf). Without the variable, for
example with `npm start` on a laptop, it does nothing. The OpenTelemetry packages are the only
runtime dependencies (`package-lock.json`); CI scans them and the image with Trivy. Details:
homelab-docs `docs/observability.md#traces`.
