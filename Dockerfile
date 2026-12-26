FROM node:22-alpine

# ssh-action needs the ssh client, and ssh needs its user to have a name.
RUN apk add --no-cache openssh-client-default && adduser -D -H -u 65532 redexer

WORKDIR /app
COPY package.json ./
COPY src ./src

USER 65532:65532
EXPOSE 8080

ENTRYPOINT ["node", "/app/src/server.js"]
