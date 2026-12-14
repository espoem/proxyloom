# Build context: the output of `nx run actor:bundle` (tmp/actor-bundle), which holds package.json, dist/,
# node_modules/ (workspace packages included) and .actor/. See docs/runbooks/actor.md.
#
# docker.io/apify/actor-node:26 (Node 26.13.1, Alpine). The digest is the multi-arch image index (amd64 and arm64),
# checked with `podman manifest inspect docker.io/apify/actor-node:26`.
FROM docker.io/apify/actor-node:26@sha256:042f8ae1a27b929b4cae62db316fa466ca77bc720ddcf8a20c624938fd621e72

WORKDIR /usr/src/app

# The base image ships its own node_modules (Crawlee 3). The Actor needs Crawlee 4.0.0-rc.3 exactly, so start clean.
RUN rm -rf ./node_modules ./package.json ./package-lock.json

COPY --chown=myuser:myuser package.json ./
COPY --chown=myuser:myuser node_modules ./node_modules
COPY --chown=myuser:myuser dist ./dist
COPY --chown=myuser:myuser .actor ./.actor

# Run as the base image's unprivileged user `myuser` (uid 100, gid 101), by number so Kubernetes can verify runAsNonRoot.
# /usr/src/app belongs to it, so the local storage directory is writable.
USER 100:101

# The rotator runs inside this process. On the Apify platform it takes APIFY_PROXY_HOSTNAME, APIFY_PROXY_PORT and
# APIFY_PROXY_PASSWORD from the environment; locally it takes ROTATOR_UPSTREAMS.
CMD ["node", "dist/main.js"]
