# ---- build ----
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

# ---- runtime ----
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY db ./db
# db/migrate.ts imports src/db/ssl.ts (host-derived TLS logic, shared with the
# app's own pool). Only db/ was excluded from `npm run build`, so this stays
# raw TypeScript here — tsx transpiles it on the fly when the pre-deploy
# command runs `npx tsx db/migrate.ts`.
COPY src ./src
# One-off operations scripts, run from this container's Coolify terminal so they act on THIS
# environment's database and bucket. /app is backend/ itself, so there is no `cd backend`:
#   npx tsx scripts/wacrm-template-image.ts tejotime_intro tejotime_intro_v2 [--apply]
# Without these lines that failed on production with ERR_MODULE_NOT_FOUND (2026-12-11): the image had
# no scripts/ at all. The script imports ../src (above) and reads its default image from
# scripts/assets. Listed one by one on purpose: the smoke scripts beside them are written for
# throwaway databases, and in here they would find production's DATABASE_URL.
COPY scripts/wacrm-template-image.ts ./scripts/
COPY scripts/assets ./scripts/assets
EXPOSE 8080
# Run the API + Socket.IO + in-process cron. (Split to a worker via a second
# service running `node dist/worker.js` when moving to BullMQ/Redis.)
CMD ["node", "dist/server.js"]
