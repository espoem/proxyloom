# The internal crawl runner. Build context: the output of `nx run actor:bundle` (tmp/actor-bundle), which holds
# package.json, dist/ and node_modules/ with the workspace packages resolved. See docs/runbooks/kubernetes.md.
# docker.io/library/node:26.13.1-alpine, the multi-arch index digest compose.yaml uses.
FROM docker.io/library/node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

WORKDIR /app

COPY package.json ./
COPY node_modules ./node_modules
COPY dist ./dist

ENV NODE_ENV=production

# The base image's unprivileged user `node` (uid 1000, gid 1000), by number so Kubernetes can verify runAsNonRoot.
USER 1000:1000

CMD ["node", "dist/main.js"]
