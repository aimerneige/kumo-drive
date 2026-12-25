FROM --platform=$BUILDPLATFORM node:22-alpine AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web ./
COPY server/internal /src/server/internal
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS server
ARG TARGETOS TARGETARCH
WORKDIR /src/server
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server ./
COPY --from=web /src/server/internal/webui/dist ./internal/webui/dist
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags="-s -w" -o /kumo . && mkdir /data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=server /kumo /kumo
COPY --from=server --chown=nonroot:nonroot /data /data
ENV KUMO_DATA_DIR=/data
VOLUME /data
EXPOSE 8090
ENTRYPOINT ["/kumo"]
