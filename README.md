# EUDIPLO load tests

A [k6](https://grafana.com/docs/k6/latest/) suite that measures how an
[EUDIPLO](https://github.com/EUDIPLO/eudiplo) deployment handles token
requests, pre-authorized OID4VCI issuance, complete OID4VP presentations and
status-list reads, alone or as a mixed workload.

The suite plays the wallet and follows OpenID4VCI 1.0 and OpenID4VP 1.0: it
takes every wallet-facing URL from the credential offer, the issuer's metadata
and the request object. What the specifications leave to the product, creating
offers and presentation requests, revoking and reading sessions, sits in one
module, [`lib/operator.ts`](lib/operator.ts). One version of the suite therefore
runs against several EUDIPLO versions, and against a deployment as well as
against the local stack it can start itself.

## Supported backend

| Suite | EUDIPLO          |
| ----- | ---------------- |
| 1.x   | 11.0.0 and newer |

CI runs every scenario against `ghcr.io/eudiplo/eudiplo:11.0.0` and `:latest`,
on every change and once a week.

## Before you start

- [k6](https://grafana.com/docs/k6/latest/set-up/install-k6/) 2.0 or newer
- Docker with Compose, only for the local stack
- Node.js 22.18 or newer for the resource table, the baseline comparison and
  the unit tests; without it the runner skips these reports
- For a deployment: an OAuth client and a tenant with an issuance and a
  presentation configuration (the local stack imports its own tenant)

## Run against the local stack

```bash
./run-all.sh --once
```

The runner starts [`stack/docker-compose.yml`](stack/docker-compose.yml), the
published backend image and PostgreSQL, waits for `/health` and runs every
scenario once. The backend imports the tenant `demo` from
[`stack/config`](stack/config) on startup, with the client `test-client` the
scenarios use by default. Its keys and secrets are public: use the stack for
load tests only. It listens on `127.0.0.1:3000`.

| Variable             | Default                           | Meaning                                              |
| -------------------- | --------------------------------- | ---------------------------------------------------- |
| `EUDIPLO_IMAGE`      | `ghcr.io/eudiplo/eudiplo:latest`  | Backend image, for example a release or a local build |
| `EUDIPLO_CONFIG_DIR` | `stack/config`                    | Folder with the tenant folders to import             |
| `EUDIPLO_ENV_FILE`   | `stack/stack.env`                 | Environment of the backend                           |
| `START_STACK`        | `true`                            | Start the stack when no backend answers at `HEALTH_URL` |
| `STOP_STACK`         | `false`                           | Remove the stack and its database after the run      |
| `LOADTEST_LIMITS`    | `true`                            | Apply the resource limits below                      |

Relative paths in `EUDIPLO_CONFIG_DIR` and `EUDIPLO_ENV_FILE` are resolved
against the current directory. If a backend already answers at `HEALTH_URL`,
the runner uses it instead of starting the stack.

When the runner starts the stack it applies
[`stack/compose.limits.yml`](stack/compose.limits.yml), which limits the backend
to 2 CPUs and 2 GB and PostgreSQL to 1 CPU and 1 GB, so that results are
comparable between runs and k6 is not competing with the backend for the same
cores. Change the limits with `LOADTEST_BACKEND_CPUS`,
`LOADTEST_BACKEND_MEMORY`, `LOADTEST_DB_CPUS` and `LOADTEST_DB_MEMORY`.

The stack keeps running after the run, so the next run starts at once. Remove
it, with its database, with `STOP_STACK=true` or:

```bash
docker compose -p eudiplo-load-test -f stack/docker-compose.yml down --volumes
```

To test a backend you built yourself, name its image:

```bash
EUDIPLO_IMAGE=eudiplo:local ./run-all.sh
```

## Run against a deployment

`--external` does not start Docker and requires an explicit target. Start with
`--once` before applying sustained load:

```bash
BASE_URL=https://eudiplo.example.com \
TENANT_ID=load-test \
CLIENT_ID=load-test-client \
CLIENT_SECRET=<secret> \
./run-all.sh --external --once
```

Without a checkout, use the image, which contains k6 and the suite and always
runs with `--external`:

```bash
docker run --rm \
  -e BASE_URL=https://eudiplo.example.com \
  -e TENANT_ID=load-test \
  -e CLIENT_ID=load-test-client \
  -e CLIENT_SECRET \
  -v "$PWD/results:/results" \
  ghcr.io/eudiplo/load-test:1 --once
```

The arguments after the image name are those of `run-all.sh`. The container
runs as user 1000 and writes the reports to `/results`; the mounted folder must
exist and be writable for that user (`mkdir -p results && chmod 777 results`
when your own user is not 1000), or Docker creates it for root.

Use a dedicated test environment: the issuance and presentation scenarios
create persistent sessions and revoke credentials, and the `load`, `stress` and
`spike` profiles generate substantial traffic. Give the client only the roles
the suite needs: `issuance:offer` and `presentation:request` for the flows,
and `credentials:status` for revocations (or set `REVOKE_RATIO=0`). With
`presentation:request` the client may also read its presentation sessions,
which `CHECK_SESSION_RESULT` and the verifier's reason in the report of a
rejected presentation use. The presentation scenario issues its
test credentials in setup, so the tenant needs an issuance configuration whose
credentials the presentation configuration accepts; [`stack/config`](stack/config)
is a tenant that works.

The wallet steps follow the URLs in offers, metadata and request objects, which
the backend builds from its `PUBLIC_URL`, so k6 must reach the backend at that
address.

The runner waits for `BASE_URL/health`. Set `HEALTH_URL` if health checks are
exposed elsewhere, or `SKIP_HEALTH_CHECK=true` if a gateway hides them; the
first request then serves as the connectivity check. A web application firewall
or rate limit in front of the deployment sees the load as coming from one
address. For private certificate authorities,
`K6_INSECURE_SKIP_TLS_VERIFY=true` disables certificate checks; use it only in
a controlled test environment.

## Profiles

Each scenario states the rate it should sustain under `load` (for example 10
issuances per second) and the latency it must meet at that rate. The profile in
`K6_PROFILE` (default `smoke`, `--once` forces `once`) turns that into the
actual workload:

| Profile  | Workload                                                 | Thresholds                                                     |
| -------- | -------------------------------------------------------- | -------------------------------------------------------------- |
| `once`   | One iteration with one virtual user                      | Latency ×5, at most 1 % failed requests                        |
| `smoke`  | 10 % of the scenario rate for 1 minute                   | As written, at most 1 % failed requests, no dropped iterations |
| `load`   | Ramp to the scenario rate in 1 minute, hold 5 minutes    | As written, at most 1 % failed requests, no dropped iterations |
| `stress` | Ramp to 2× and 4× the scenario rate                      | Latency ×3, up to 5 % failed requests                          |
| `spike`  | Jump to 10× the scenario rate for 1 minute, then recover | Latency ×5, up to 10 % failed requests                         |

All profiles except `once` use k6's arrival-rate executors: k6 starts
iterations at the stated rate whether or not earlier ones have finished, as
independent wallets would. When the backend slows down, the load does not back
off; latency grows and k6 reports `dropped_iterations` once it runs out of
virtual users. In `smoke` and `load` a dropped iteration fails the run; in
`stress` and `spike` it marks the point where the deployment saturates.

`once` is a functional check: it measures one request per stage, often the first
one a freshly started backend serves, so its latency limits only catch a gross
regression.

Every scenario also requires more than 99 % of its checks to pass.

Under `load` and `stress` the flows pause 1–5 seconds between the operator
creating an offer and the wallet using it, and again before the wallet answers
a presentation request, like a user scanning a QR code and confirming the
disclosure. This keeps sessions open concurrently as in production. Set
`THINK_TIME_MIN` and `THINK_TIME_MAX` (seconds) to change it; `once` and
`smoke` default to no pause and `spike` to 0–1 seconds.

## Scenarios

Without scenario arguments the runner executes all five. Name scenarios to run
a subset:

```bash
K6_PROFILE=load ./run-all.sh --external api-auth pre-auth-issuance
```

| Scenario              | Rate under `load`   | Exercises                                                                                                                                                                                  |
| --------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `api-auth`            | 30/s                | The operator's client credentials token request                                                                                                                                            |
| `pre-auth-issuance`   | 10/s                | Offer, token, nonce and credential request of the pre-authorized code flow with a generated holder key; revokes a share of the issued credentials, which re-signs the status list          |
| `oid4vp-presentation` | 10/s                | Presentation request, request object, and the wallet response: an SD-JWT VC presentation with key binding, encrypted for the verifier, so signature, trust-list, status-list and DCQL checks run under load |
| `status-list`         | 200/s               | Status list discovery and downloads; when the tenant has no status list yet, setup issues one credential                                                                                   |
| `mixed`               | 10 + 10 + 100 + 5/s | Issuance, presentation, status-list reads and token requests at the same time                                                                                                              |

`mixed` is the scenario for a capacity figure: the flows compete for the same
database, keys and CPUs as in production. Its rates default to 10 issuances,
10 presentations, 100 status checks and 5 token requests per second and are set
with `MIXED_ISSUANCE_RATE`, `MIXED_PRESENTATION_RATE`, `MIXED_STATUS_LIST_RATE`
and `MIXED_AUTH_RATE`.

The flows request the operator token once in setup and reuse it, renewing it
shortly before it expires; only `api-auth` and the token flow of `mixed`
request a token per iteration. Each virtual user fetches the issuer's and the
authorization server's metadata once and keeps it, as a wallet does. Requests
made in setup are not part of the per-stage latencies.

## Variables

| Variable                               | Default                             | Meaning                                                                             |
| -------------------------------------- | ----------------------------------- | ----------------------------------------------------------------------------------- |
| `BASE_URL`                             | `http://localhost:3000`             | Address of the backend                                                              |
| `K6_PROFILE`                           | `smoke`                             | `once`, `smoke`, `load`, `stress` or `spike`                                        |
| `TENANT_ID`                            | `demo`                              | Tenant used by the scenarios                                                        |
| `CLIENT_ID`, `CLIENT_SECRET`           | `test-client`, `test-client-secret` | OAuth client of that tenant                                                         |
| `CREDENTIAL_CONFIG_ID`                 | `pid`                               | Credential configuration issued by the flows                                        |
| `REQUEST_ID`                           | `age-over-18`                       | Presentation configuration used by the presentation flow                            |
| `REVOKE_RATIO`                         | `0.1`                               | Share of issued credentials that are revoked (0 to 1)                               |
| `CREDENTIAL_POOL_SIZE`                 | `5`                                 | Credentials issued in setup for the presentation flow                               |
| `CREDENTIAL_JWT`, `HOLDER_PRIVATE_JWK` | -                                   | Present this SD-JWT VC, bound to this key, instead of issuing credentials in setup  |
| `DCQL_CREDENTIAL_ID`                   | first `dc+sd-jwt` query             | DCQL credential query the wallet answers                                            |
| `CHECK_SESSION_RESULT`                 | `false`                             | Also read each presentation session and expect `completed`                          |
| `THINK_TIME_MIN`, `THINK_TIME_MAX`     | per profile                         | Seconds the user pauses between steps                                               |
| `SEED_SESSIONS`                        | `0`                                 | Sessions created in setup before the measured run (see below)                       |
| `SEED_BATCH_SIZE`                      | `50`                                | Parallel requests per seeding batch                                                 |
| `K6_SETUP_TIMEOUT`                     | `15m`                               | Time allowed for setup: credential pool and seeding                                 |
| `MAX_LISTS`                            | `5`                                 | Maximum number of status lists fetched per iteration                                |
| `HEALTH_URL`                           | `BASE_URL/health`                   | Readiness endpoint the runner waits for                                             |
| `SKIP_HEALTH_CHECK`                    | `false`                             | Do not wait for the readiness endpoint                                              |
| `SUMMARY_DIR`                          | `results`                           | Output directory (`/results` in the image)                                          |
| `CLEAN_RESULTS`                        | `true`                              | Delete earlier results before the run (`false` in the image)                        |
| `PAUSE_BETWEEN`                        | `5`                                 | Seconds between scenarios (`--once` sets 0)                                         |
| `PROMETHEUS_RW_URL`                    | -                                   | Also push k6 metrics to a Prometheus remote-write endpoint                          |
| `BASELINE_COMPARE`                     | `true`, `false` with `--external`   | Compare the p95 values with the baseline (see [Results](#results))                  |
| `BASELINE_TOLERANCE`                   | `0.2`                               | Allowed p95 increase over the baseline                                              |
| `BASELINE_MIN_MS`                      | `5`                                 | Ignore p95 increases of at most this many milliseconds                              |
| `BASELINE_ENFORCE`                     | `false`                             | Fail the run when a stage exceeds the tolerance or the comparison fails             |
| `RESOURCE_STATS`                       | see [Results](#results)             | Sample `docker stats`, capture the backend log and count its errors                 |

## Existing data

A fresh stack has empty session tables, so slow queries and missing indexes
only show once data accumulates. With `SEED_SESSIONS=20000`, the setup of
`pre-auth-issuance`, `oid4vp-presentation` and `mixed` creates that many
sessions, half issuance offers and half presentation requests, before the
measured run starts. Each of these scenarios seeds on its own, so a run of all
scenarios adds the sessions three times; `api-auth` and `status-list` ignore
`SEED_SESSIONS`. The sessions are never redeemed, like abandoned QR codes:

```bash
K6_PROFILE=load SEED_SESSIONS=20000 ./run-all.sh mixed
```

## Results

For each scenario the runner writes to `SUMMARY_DIR`, with the run's timestamp
and profile in the file name:

| File                   | Content                                                                |
| ---------------------- | ---------------------------------------------------------------------- |
| `….json`               | Metrics, thresholds and checks; contains no key material               |
| `….md`, `….txt`        | Latency per stage (median, p95, p99, max) with thresholds              |
| `….log`                | k6 output                                                              |
| `…-docker-stats.jsonl` | `docker stats` samples of the stack, with `RESOURCE_STATS` (see below) |
| `…-backend.log`        | The backend's log lines during the scenario, with `RESOURCE_STATS`     |

Once per run, the runner also writes `…-baseline.md` with the baseline
comparison, unless that is skipped (see below), and with `RESOURCE_STATS` the
whole log of the stack as `compose.log`. The runner also writes `compose.log`
when the stack it started does not become healthy.

When the target is the local stack, whether the runner started it or found it
running, the runner samples `docker stats` during each scenario. The Markdown
report then lists the peak CPU and memory per container and the number of
`ERROR`/`FATAL` and `WARN` lines the backend logged during the run.
`RESOURCE_STATS=true` or `false` overrides this. In GitHub Actions the reports
are added to the job summary, and every failed scenario gets an error
annotation on the checks with the breached thresholds, failed checks, the most
frequent k6 errors (for a rejected presentation, with the verifier's reason)
and, with `RESOURCE_STATS`, the most frequent backend `WARN`, `ERROR` and
`FATAL` messages.

After the scenarios, the runner compares the p95 of every stage with
[`baseline.json`](baseline.json) for the same profile and reports stages that
are more than `BASELINE_TOLERANCE` (20 %) and more than `BASELINE_MIN_MS`
(5 ms) slower. Set `BASELINE_ENFORCE=true` to fail the run on such a
regression. `once` runs are not compared, and a profile or scenario without a
recorded baseline is reported as such and never fails. A stage in the baseline
that the run did not measure is listed as missing. Without Node.js the
comparison is skipped with a warning, and an unreadable baseline or summary is
reported; `BASELINE_ENFORCE=true` fails the run in both cases. To record a new
baseline from a run, for example after an intended change or on different
hardware:

```bash
node compare-baseline.mjs --update results/*-smoke-*.json
```

Baselines depend on the hardware and the resource limits; compare runs from the
same environment. The committed values cover the `smoke` profile and come from
the local stack with its default limits on a GitHub-hosted `ubuntu-latest`
runner, so on other hardware a reported regression may only mean a slower
machine.

For the same reason, runs with `--external`, and so all runs of the image, are
not compared by default. To compare a deployment with its own earlier runs,
record a baseline from one of them as above and set `BASELINE_COMPARE=true`.
Record every scenario you compare; the others keep the committed values.
`BASELINE_ENFORCE=true` also turns the comparison on, and is refused together
with `BASELINE_COMPARE=false`.

Without a checkout, record the baseline with the image and mount it for later
runs with `-v "$PWD/results/baseline.json:/suite/baseline.json:ro"`:

```bash
docker run --rm --entrypoint node -v "$PWD/results:/suite/results" \
  ghcr.io/eudiplo/load-test:1 compare-baseline.mjs --update \
  --baseline results/baseline.json results/*-smoke-*.json
```

To see the backend side of a run, start EUDIPLO's
[monitoring stack](https://docs.eudiplo.com/operate/monitoring) and set
`PROMETHEUS_RW_URL=http://localhost:9090/api/v1/write`. In the image, `localhost`
is the container: on Linux add `--network host` to `docker run`, elsewhere use
`http://host.docker.internal:9090/api/v1/write`.

## Use it in a pipeline

Pin a tag of this repository, build or pull the backend to test and name its
image:

```yaml
- uses: actions/checkout@v7
  with:
    repository: EUDIPLO/load-test
    ref: v1.0.0
    path: load-test
- run: ./load-test/run-all.sh
  env:
    EUDIPLO_IMAGE: my-backend:${{ github.sha }}
    K6_PROFILE: smoke
```

The runner needs k6 on the path. To test with the tenant configuration of the
backend's own repository instead of the one in this suite, set
`EUDIPLO_CONFIG_DIR` to the folder that holds the tenant folders.

## Development

```bash
npm test
```

runs the unit tests of the profiles, thresholds, wallet cryptography, operator
adapter, summaries and baseline comparison with Node.js, and of the runner's
baseline settings with bash; no k6, backend or dependency is needed.
`test/shims` replaces the k6 modules.

| Path                  | Content                                                              |
| --------------------- | -------------------------------------------------------------------- |
| `scenarios/`          | One k6 script per scenario: rates, thresholds, setup                 |
| `k6.config.ts`        | Profiles: how a rate and thresholds become k6 options                |
| `lib/flows/`          | The wallet: issuance, presentation, status lists, metadata discovery |
| `lib/crypto.ts`       | Proofs, SD-JWT disclosures, key binding, response encryption         |
| `lib/operator.ts`     | The product's management API; the only file with EUDIPLO paths       |
| `stack/`              | The local stack and its tenant                                       |
| `run-all.sh`          | The runner                                                           |

A test fails when a file outside `lib/operator.ts` contains a product path.
When a new EUDIPLO release changes the management API, change the adapter, and
keep the previous behavior for as long as the oldest supported release in the
table above needs it.

Commits follow [Conventional Commits](https://www.conventionalcommits.org/)
and are signed off (`git commit -s`), as in
[EUDIPLO](https://github.com/EUDIPLO/eudiplo/blob/main/CONTRIBUTING.MD). A tag
`v<major>.<minor>.<patch>` publishes the image `ghcr.io/eudiplo/load-test` as
`<major>.<minor>.<patch>`, `<major>.<minor>`, `<major>` and `latest`; `edge`
follows `main`.

## License

[Apache-2.0](LICENSE)
