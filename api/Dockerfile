FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4
WORKDIR /app
RUN mkdir -p /data && chown bun:bun /data
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY . .
ENV DATA_DIR=/data PORT=8080 NODE_ENV=production
USER bun
EXPOSE 8080
CMD ["bun", "server.ts"]
