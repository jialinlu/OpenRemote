FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787
COPY --chown=node:node package.json ./
COPY --from=deps --chown=node:node /app/node_modules/ws ./node_modules/ws
COPY --chown=node:node shared/protocol.cjs ./shared/protocol.cjs
COPY --chown=node:node server ./server
USER node
EXPOSE 8787
CMD ["node", "server/index.cjs"]
