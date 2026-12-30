FROM node:22-bookworm-slim AS build
WORKDIR /app
RUN corepack enable && apt-get update && apt-get install -y --no-install-recommends python3 make g++ ca-certificates
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build
# Runtime dependencies only. The fonts and emoji sheets draw Telegram sticker packs, which Slack never does.
RUN CI=true pnpm install --frozen-lockfile --prod \
  && rm -rf node_modules/@fontpkg node_modules/emoji-datasource-apple node_modules/typescript \
  && find node_modules/ffprobe-static/bin -type f ! -path '*/linux/x64/*' -delete

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssh-client ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY --from=build /app/package.json package.json
COPY --from=build /app/prompts prompts
COPY --from=build /app/packages/db/drizzle packages/db/drizzle
COPY deploy/in-sandbox /usr/local/bin/in-sandbox
USER node
ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/index.mjs"]
