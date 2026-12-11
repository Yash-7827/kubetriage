# syntax=docker/dockerfile:1
# kubetriage: multi-stage build, non-root runtime.
#   docker build -t kubetriage:dev .
#   docker run --rm -p 8080:8080 kubetriage:dev                      # HTTP server (default)
#   docker run --rm kubetriage:dev node dist/cli.js --help            # CLI
ARG NODE_IMAGE=node:22-alpine

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM ${NODE_IMAGE}
ENV NODE_ENV=production PORT=8080
WORKDIR /app
# Files stay owned by root and read-only to the app user, so the container works with
# readOnlyRootFilesystem and the process cannot change its own code.
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# The node image's unprivileged user, by uid so runAsNonRoot can verify it.
USER 1000:1000
EXPOSE 8080
ENTRYPOINT ["node"]
CMD ["dist/server.js"]
