FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY --chown=node:node src src
COPY --chown=node:node public public
USER node
CMD ["node","src/server.js"]
