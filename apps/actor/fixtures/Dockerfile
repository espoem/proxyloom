# The static look-alike of the NRPZS and EMA sites (apps/actor/fixtures/server.ts), for the kind smoke and compose.
# Build from the repository root:
#   podman build -f apps/actor/fixtures/Dockerfile -t proxyloom-fixture:local .
# docker.io/library/node:26.13.1-alpine, the multi-arch index digest compose.yaml uses. Node runs the TypeScript directly.
FROM docker.io/library/node@sha256:dbb2466ce9312874d6fb2e7424c0b85a11ba3da17d1c322d0760c78c47d031ff
COPY apps/actor/fixtures /fixture
ENV FIXTURE_HOST=0.0.0.0 FIXTURE_PORT=8080
# The base image's unprivileged user `node` (uid 1000).
USER 1000:1000
EXPOSE 8080
CMD ["node", "/fixture/server.ts"]
