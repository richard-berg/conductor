FROM alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS guest
RUN apk add --no-cache docker-engine docker-cli containerd-ctr linux-virt socat iproute2 && \
    ls /boot && dockerd --version && ctr images import --help

FROM alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS database
RUN apk add --no-cache skopeo jq
ARG POSTGRES=f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
RUN set -eu; ref="docker://docker.io/library/postgres@sha256:$POSTGRES"; \
    skopeo inspect --raw "$ref" > /index; echo "$POSTGRES  /index" | sha256sum -c -; \
    skopeo copy --preserve-digests "$ref" oci:/oci:17-alpine; \
    cp /index "/oci/blobs/sha256/$POSTGRES"; \
    jq -cn --arg digest "sha256:$POSTGRES" --argjson size "$(wc -c < /index)" \
     '{schemaVersion:2,manifests:[{mediaType:"application/vnd.oci.image.index.v1+json",digest:$digest,size:$size,annotations:{"org.opencontainers.image.ref.name":"docker.io/library/postgres:17-alpine"}}]}' > /oci/index.json; \
    tar -cf /postgres.tar -C /oci .

FROM alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS launcher
RUN apk add --no-cache qemu-system-x86_64 qemu-modules cpio zstd && qemu-system-x86_64 -netdev help

FROM launcher AS pack
COPY --from=guest / /guest/
COPY --from=database /postgres.tar /guest/
COPY init.sh /guest/init
RUN set -eo pipefail; cd /guest; sed -i 's/\r$//' init; chmod 755 init; \
    find . -path ./boot -prune -o -print0 | cpio -o -0 -H newc | zstd -1 -o /guest.cpio.zst

FROM launcher
COPY --from=guest /boot/vmlinuz-virt /kernel
COPY --from=pack /guest.cpio.zst /
COPY launch.sh /
RUN sed -i 's/\r$//' /launch.sh
USER nobody
ENTRYPOINT ["timeout","-k","5","3000","/bin/sh","/launch.sh"]
