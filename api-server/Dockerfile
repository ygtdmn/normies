FROM node:22-slim

# pnpm comes in the version package.json names.
RUN corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod=false

COPY tsconfig.json ./
COPY src/ ./src/

RUN pnpm build

RUN pnpm prune --prod

USER node

EXPOSE 3000

CMD ["node", "dist/index.js"]
