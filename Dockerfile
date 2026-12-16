# k6 and the suite in one image, to run it against a deployment without a
# checkout:
#
#   docker run --rm -e BASE_URL=https://eudiplo.example.com \
#     -e TENANT_ID=... -e CLIENT_ID=... -e CLIENT_SECRET=... \
#     -v "$PWD/results:/results" ghcr.io/eudiplo/load-test --once
#
# The image cannot start the local stack; it always runs with --external.

FROM grafana/k6:2.2.0@sha256:9bd01d6941fca969cb61bb57d2da5ee9b385fe2aa8881df3798c196564d6ace6 AS k6

# Node.js is used for the reports: resource table, baseline comparison and
# failure annotations.
FROM node:26-alpine@sha256:df75aada7d777a1df91caffb68473c444bd6c9704280d878e6d66b4f638a58d3

RUN apk add --no-cache bash curl

COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6

WORKDIR /suite
COPY k6.config.ts baseline.json compare-baseline.mjs run-all.sh ./
COPY lib ./lib
COPY scenarios ./scenarios

RUN mkdir /results && chown node:node /results
USER node

ENV SUMMARY_DIR=/results \
    # A mounted results folder may hold other files; never delete it.
    CLEAN_RESULTS=false
VOLUME /results

ENTRYPOINT ["/suite/run-all.sh", "--external"]
