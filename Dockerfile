FROM node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4 AS base
WORKDIR /app

FROM base AS issuer
COPY demo/issuer.js demo/identity.html demo/
USER node
CMD ["node", "demo/issuer.js"]

FROM base AS renderer
COPY renderer renderer
USER node
CMD ["node", "renderer/serve.js"]

FROM base AS host
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY host host
COPY docs docs
COPY config/host.example.json config/host.example.json
USER node
EXPOSE 8080
CMD ["node", "host/main.js"]
