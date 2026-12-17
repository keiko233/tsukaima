# syntax=docker/dockerfile:1.29

# The updater only moves images and restarts one Compose service. It is COPY-only on purpose: no
# RUN step means CI builds both architectures without emulation, in seconds. `docker:cli` already
# ships the Compose plugin plus the busybox tools the script needs (sh, sed, tar, stat).
FROM docker:cli

COPY --chmod=0755 updater.sh /usr/local/bin/tsukaima-updater

LABEL org.opencontainers.image.title="tsukaima-updater" \
	org.opencontainers.image.description="Applies published tsukaima images to a Compose deployment"

ENTRYPOINT ["/usr/local/bin/tsukaima-updater"]
CMD ["watch"]
