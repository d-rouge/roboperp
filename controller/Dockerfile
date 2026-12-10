# syntax=docker/dockerfile:1
# Build context is the repository root: the API imports the shared
# `@algo-trading/strategies` workspace and ships the Vite dashboard build.
ARG NODE_VERSION=22-alpine

FROM node:${NODE_VERSION} AS build
WORKDIR /home/node/app
RUN chown node:node /home/node/app
ENV NODE_ENV=development
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node strategies/package.json ./strategies/
COPY --chown=node:node sampleBot/package.json ./sampleBot/
COPY --chown=node:node controller/api/package.json ./controller/api/
COPY --chown=node:node controller/web/package.json ./controller/web/
USER node
RUN npm ci
COPY --chown=node:node strategies ./strategies
COPY --chown=node:node controller ./controller
RUN npm run build --workspace @algo-trading/strategies \
 && npm run build --workspace @controller/web \
 && npm run build --workspace @controller/api

FROM node:${NODE_VERSION} AS production-dependencies
WORKDIR /home/node/app
RUN chown node:node /home/node/app
ENV NODE_ENV=production
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node strategies/package.json ./strategies/
COPY --chown=node:node controller/api/package.json ./controller/api/
COPY --chown=node:node controller/web/package.json ./controller/web/
USER node
RUN npm ci --omit=dev --workspace @algo-trading/strategies --workspace @controller/api --include-workspace-root

FROM node:${NODE_VERSION} AS runtime
LABEL org.opencontainers.image.title="roboperp-controller" \
      org.opencontainers.image.description="Bot controller API and dashboard"
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3100
WORKDIR /home/node/app
RUN chown node:node /home/node/app
COPY --from=production-dependencies --chown=node:node /home/node/app/node_modules ./node_modules
COPY --from=build --chown=node:node /home/node/app/package.json /home/node/app/package-lock.json ./
COPY --from=build --chown=node:node /home/node/app/strategies/package.json ./strategies/package.json
COPY --from=build --chown=node:node /home/node/app/strategies/dist ./strategies/dist
COPY --from=build --chown=node:node /home/node/app/controller/api/package.json ./controller/api/package.json
COPY --from=build --chown=node:node /home/node/app/controller/api/dist ./controller/api/dist
# The API resolves the dashboard relative to its own dist directory.
COPY --from=build --chown=node:node /home/node/app/controller/web/dist ./controller/web/dist
USER node
EXPOSE 3100
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3100)+'/api/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "controller/api/dist/main.js"]
