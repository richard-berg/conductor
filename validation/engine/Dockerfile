FROM alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS guest
RUN apk add --no-cache docker-engine docker-cli containerd-ctr linux-virt socat iproute2 && \
    ls /boot && dockerd --version && ctr images import --help

FROM alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS fetch
RUN apk add --no-cache skopeo jq

FROM fetch AS database
ARG POSTGRES=f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
RUN set -eu; ref="docker://docker.io/library/postgres@sha256:$POSTGRES"; \
    skopeo inspect --raw "$ref" > /index; echo "$POSTGRES  /index" | sha256sum -c -; \
    skopeo copy --preserve-digests "$ref" oci:/oci:17-alpine; \
    cp /index "/oci/blobs/sha256/$POSTGRES"; \
    jq -cn --arg digest "sha256:$POSTGRES" --argjson size "$(wc -c < /index)" \
     '{schemaVersion:2,manifests:[{mediaType:"application/vnd.oci.image.index.v1+json",digest:$digest,size:$size,annotations:{"org.opencontainers.image.ref.name":"docker.io/library/postgres:17-alpine"}}]}' > /oci/index.json; \
    tar -cf /postgres.tar -C /oci .

FROM fetch AS garage
ARG GARAGE=4b5a318fc9fe2fbec5d3af590eeafe05d83492e6411266fa0b9e215c20264013
# Preserve the registry bytes even for Docker media types. Converting a
# manifest to OCI would change its digest and break offline lookup by pin.
RUN set -eu; ref="docker://docker.io/dxflrs/garage@sha256:$GARAGE"; \
    skopeo inspect --raw "$ref" > /index; echo "$GARAGE  /index" | sha256sum -c -; \
    skopeo --override-os linux --override-arch amd64 copy --preserve-digests "$ref" dir:/image; \
    manifest=$(jq -er --arg pin "sha256:$GARAGE" 'if .manifests then .manifests[] | select(.platform.os=="linux" and .platform.architecture=="amd64") | .digest else $pin end' /index); \
    echo "${manifest#sha256:}  /image/manifest.json" | sha256sum -c -; \
    mkdir -p /oci/blobs/sha256; echo '{"imageLayoutVersion":"1.0.0"}' > /oci/oci-layout; \
    blobs=$(jq -er '.config.digest, .layers[].digest' /image/manifest.json); \
    for blob in $blobs; do \
      file="/image/${blob#sha256:}"; echo "${blob#sha256:}  $file" | sha256sum -c -; \
      cp "$file" /oci/blobs/sha256/; \
    done; \
    mv /image/manifest.json "/oci/blobs/sha256/${manifest#sha256:}"; \
    cp /index "/oci/blobs/sha256/$GARAGE"; \
    jq -c --arg digest "sha256:$GARAGE" --argjson size "$(wc -c < /index)" \
     '{schemaVersion:2,manifests:[{mediaType:.mediaType,digest:$digest,size:$size,annotations:{"org.opencontainers.image.ref.name":"docker.io/dxflrs/garage:v2.6.0"}}]}' /index > /oci/index.json; \
    tar -cf /garage.tar -C /oci .

FROM alpine@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS launcher
RUN apk add --no-cache qemu-system-x86_64 qemu-modules cpio zstd && qemu-system-x86_64 -netdev help

FROM launcher AS pack
COPY --from=guest / /guest/
COPY --from=database /postgres.tar /guest/
COPY --from=garage /garage.tar /guest/
COPY init.sh /guest/init
RUN set -eo pipefail; cd /guest; sed -i 's/\r$//' init; chmod 755 init; \
    find . -path ./boot -prune -o -print0 | cpio -o -0 -H newc | zstd -1 -o /guest.cpio.zst

FROM launcher
COPY --from=guest /boot/vmlinuz-virt /kernel
COPY --from=pack /guest.cpio.zst /
COPY launch.sh /
# The private Linux build context can supply a root-only script.
RUN sed -i 's/\r$//' /launch.sh && chmod 0555 /launch.sh
USER nobody
RUN --network=none test -r /launch.sh
ENTRYPOINT ["timeout","-k","5","3000","/bin/sh","/launch.sh"]
