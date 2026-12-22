FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src

USER 65532:65532
EXPOSE 8080

ENTRYPOINT ["node", "/app/src/server.js"]
