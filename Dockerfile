FROM node:22-trixie-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
ENV NODE_ENV=production
COPY server ./server
COPY scripts ./scripts
COPY server.js ./
USER node
EXPOSE 3002
CMD ["node", "server.js"]
