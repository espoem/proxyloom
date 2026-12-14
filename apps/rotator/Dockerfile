# The standalone rotator proxy. Build context: the output of `nx run rotator:bundle` (tmp/rotator-bundle), which holds
# package.json, dist/ and node_modules/ with the workspace packages resolved. See docs/runbooks/kubernetes.md.
#   podman build -f apps/rotator/Dockerfile -t proxyloom-rotator:local tmp/rotator-bundle
# docker.io/library/node:26.13.1-alpine, the multi-arch index digest compose.yaml uses.
FROM docker.io/library/node:26-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5
WORKDIR /app
COPY package.json ./
COPY node_modules ./node_modules
COPY dist ./dist
ENV NODE_ENV=production ROTATOR_HOST=0.0.0.0 ROTATOR_PORT=8080
# The base image's unprivileged user `node` (uid 1000), by number so Kubernetes can verify runAsNonRoot.
USER 1000:1000
EXPOSE 8080
CMD ["node", "dist/main.js"]
