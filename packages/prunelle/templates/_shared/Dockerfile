# The app as one binary on an image holding only glibc and certificates, run by a user without root.
# docker build -t __APP_NAME__ . && docker run -p 127.0.0.1:3000:3000 __APP_NAME__

FROM oven/bun:__BUN_VERSION__ AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
# The image ships the data folder empty, whatever the build opened in it.
RUN bunx prunelle build --compile server && rm -rf data && mkdir data

FROM gcr.io/distroless/base-debian12
WORKDIR /app
COPY --from=build /app/server ./server
# SQLite files go here; a mounted folder must be writable by uid 1000.
COPY --from=build --chown=1000:1000 /app/data ./data
USER 1000:1000
# Inside the container the server listens on every interface; publish its port on 127.0.0.1 and put a proxy in front.
ENV HOST=0.0.0.0 PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD ["./server", "--health"]
CMD ["./server"]
