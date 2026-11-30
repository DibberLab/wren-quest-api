FROM node:22-alpine
WORKDIR /app
COPY package.json server.js bible.js ./
ENV NODE_ENV=production PORT=3070 WQ_DATA=/data
EXPOSE 3070
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3070/healthz >/dev/null || exit 1
CMD ["node", "server.js"]
