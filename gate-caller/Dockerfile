ARG BUILD_FROM
FROM ${BUILD_FROM}

RUN apk add --no-cache socat

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY src/ ./src/

CMD ["bun", "run", "/app/src/main.ts"]
