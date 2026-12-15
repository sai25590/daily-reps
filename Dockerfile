# syntax=docker/dockerfile:1
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production PORT=8080
WORKDIR /app
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node web ./web
COPY --chown=node:node data ./data
COPY --chown=node:node package.json ./
USER node
EXPOSE 8080
# The app. The scheduled job runs the same image with `node dist/tick.js` instead.
CMD ["node", "dist/main.js"]
