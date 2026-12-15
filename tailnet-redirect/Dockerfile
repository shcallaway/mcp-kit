# Redirect-only service for a custom domain wildcard -> the tailnet.
# Railway: root directory `tailnet-redirect`, variable TS_TAILNET_SUFFIX.
FROM oven/bun:1.3-alpine
WORKDIR /app
COPY server.ts .
ENV PORT=8080
USER bun
CMD ["bun", "server.ts"]
