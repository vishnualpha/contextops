FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
COPY test ./test
RUN npx tsc

FROM node:22-alpine
WORKDIR /app
ENV CONTEXTOPS_DATA=/data
COPY package.json ./
COPY --from=build /app/dist/src ./dist/src
COPY public ./public
VOLUME /data
EXPOSE 4319
CMD ["node", "dist/src/cli.js", "serve"]
