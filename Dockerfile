# One image for every service (and the tools): the command picks which one runs.
#   node dist/registration/main.js   the registration service (migrates the database, serves the admin pages)
#   node dist/class/main.js          the class service
#   node dist/club/main.js           the club service
#   node dist/tools/<name>.js        a tool

# Admin pages
FROM node:24-slim AS admin
WORKDIR /build/admin
COPY admin/package.json admin/package-lock.json ./
RUN npm ci
COPY admin/ ./
RUN npm run build

# Server code, compiled
FROM node:24-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src/ src/
RUN npm run build
# What the image ships besides the code, put here first so that the fingerprints below hash the very files the image
# gets. dist/fingerprints.json has one hash per service of everything it runs, and one of the deployment files;
# deploy.sh compares them before it deploys one service on its own (src/tools/fingerprints.ts).
COPY --from=admin /build/admin/dist admin/dist/
COPY school-rules/ school-rules/
COPY data/ data/
COPY config/school.example.json config/school.example.json
COPY config/club/doudizhu-phrases.example.json config/club/emoji.example.json config/club/
# The deployment files, for their fingerprint only: the image does not ship them.
COPY deploy/ deploy/
RUN node dist/tools/fingerprints.js

# Production dependencies only
FROM node:24-slim AS deps
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24-slim
WORKDIR /app
COPY --from=deps /build/node_modules node_modules/
COPY --from=build /build/dist dist/
COPY --from=build /build/admin/dist admin/dist/
COPY --from=build /build/package.json ./
COPY --from=build /build/school-rules school-rules/
COPY --from=build /build/data data/
COPY --from=build /build/config config/
# The `node` user of the base image, not root.
USER node
EXPOSE 8080 8081 8082 8083
CMD ["node", "dist/registration/main.js"]
