FROM oven/bun:1.4.5-slim@sha256:b780593f3e10918cbdaec3d5a08d52224b9198069a65eb47812085c2ec007643
WORKDIR /app
RUN mkdir -p /data && chown bun:bun /data
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY . .
ENV DATA_DIR=/data PORT=8080 NODE_ENV=production
USER bun
EXPOSE 8080
CMD ["bun", "server.ts"]
