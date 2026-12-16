# Hexgate auth image (Better Auth: SSO sign-in and the hand-off token). Build
# from the REPO ROOT (platform/auth/Dockerfile.dockerignore allowlists what is
# sent):
#   docker build --platform linux/amd64 -f platform/auth/Dockerfile -t hexgate-auth .
# Image pinned by digest (tag kept for readability). Node 22 runs the .ts
# sources directly (type stripping), so there is no build step.
FROM node:22-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

WORKDIR /app
ENV NODE_ENV=production

# Deps in their own layer so they cache until the lock changes.
COPY platform/auth/package.json platform/auth/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

COPY platform/auth/src ./src

# Drop root. /app stays root-owned, so a compromised process cannot rewrite the
# code it runs. The image's own `node` user (uid 1000).
USER node

EXPOSE 3000

# Liveness only: the process exits at start-up, before serving /healthz, when
# its database is unreachable or the migration fails.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["node", "-e", "fetch('http://localhost:3000/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["node", "src/server.ts"]
