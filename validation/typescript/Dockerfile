FROM alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS cli
RUN apk add --no-cache docker-cli

FROM node:26-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be AS dependencies
ARG PNPM
RUN npm install --global --ignore-scripts --no-audit --no-fund pnpm@$PNPM
WORKDIR /deps
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chown=node:node apps/ apps/
COPY --chown=node:node packages/ packages/
COPY --chown=node:node tooling/ tooling/
RUN chown node:node /deps
USER node
RUN test "$(node -p 'require("./package.json").packageManager')" = pnpm@$PNPM && \
    pnpm install --frozen-lockfile --ignore-scripts
RUN chmod a+r node_modules/.pnpm-workspace-state-v1.json
# Turbo uses execve, which cannot run npm's scriptless pnpm placeholder.
ENV PATH="/usr/local/lib/node_modules/pnpm/node_modules/@pnpm/exe.linux-x64:${PATH}"
RUN --network=none test "$(pnpm --version)" = "$PNPM"

FROM dependencies AS tactus
COPY --from=cli /lib/ld-musl-x86_64.so.1 /lib/
COPY --from=cli /usr/bin/docker /usr/local/bin/docker
ENV DOCKER_HOST=tcp://127.0.0.1:2375 TESTCONTAINERS_HOST_OVERRIDE=127.0.0.1 TESTCONTAINERS_RYUK_DISABLED=true
ENV HOME=/tmp TURBO_TELEMETRY_DISABLED=1
USER nobody
RUN --network=none docker --version

FROM dependencies AS honest-onions
RUN --network=none pnpm rebuild esbuild @embedded-postgres/linux-x64 && \
    chmod a+r node_modules/.pnpm-workspace-state-v1.json
ENV HOME=/tmp TURBO_TELEMETRY_DISABLED=1
USER nobody
