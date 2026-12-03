# syntax=docker/dockerfile:1

# One image for the API and the worker: they are the same build, started with
# a different entry point (`node dist/main.js`, `node dist/worker.js`).
# Configuration comes from the environment only; no .env is copied in.

ARG NODE_IMAGE=node:24.22.3-slim

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM deps AS build
COPY . .
# prisma.config.ts requires a DATABASE_URL to load, but generating the client
# connects to nothing, so any well-formed one does.
RUN DATABASE_URL=postgresql://build@localhost/build npx prisma generate \
  && npm run build

# Migrations are a release step run before the new image starts, never part of
# building it (§15, phase 11): this target carries the Prisma CLI for that.
FROM build AS migrate
USER node
CMD ["npx", "prisma", "migrate", "deploy"]

FROM build AS prune
RUN npm prune --omit=dev

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app
# package.json for "type": "module"; without it Node reads dist as CommonJS.
COPY --from=prune /app/package.json ./
COPY --from=prune /app/node_modules ./node_modules
COPY --from=prune /app/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
