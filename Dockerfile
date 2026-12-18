# Browser AI Bridge — headless server image
# Runs the OpenAI-compatible API in native API mode (no browser needed).
#
#   docker run -e OPENAI_API_KEY=sk-... -e BAB_API_TOKEN=$(openssl rand -base64 32) \
#              -p 127.0.0.1:3000:3000 bab
#
# Every API call must send `Authorization: Bearer $BAB_API_TOKEN`.
# For browser providers, run the desktop app or CLI on a host with Chrome.

FROM node:22-slim AS build
WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
COPY packages ./packages
COPY apps ./apps
COPY examples ./examples

RUN npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:22-slim
WORKDIR /app

ENV NODE_ENV=production

# The token is mandatory: a container can be exposed to a network by accident,
# so the server refuses to start without an operator-provided secret.
ENV BAB_API_TOKEN=""
ENV BAB_API_FORMAT="openai"
ENV BAB_API_MODEL=""

COPY --from=build /app ./

EXPOSE 3000

# `--allow-remote` is explicit: binding 0.0.0.0 is a deliberate network mode.
# The CLI still requires the bearer token on every non-public route.
CMD ["sh", "-c", "if [ -z \"$BAB_API_TOKEN\" ] || [ -z \"$BAB_API_MODEL\" ]; then echo 'BAB_API_TOKEN and BAB_API_MODEL are required.' >&2; exit 1; fi; exec node apps/cli/dist/index.js serve --host 0.0.0.0 --port 3000 --connection api --api \"$BAB_API_FORMAT\" --api-model \"$BAB_API_MODEL\" --allow-remote"]
