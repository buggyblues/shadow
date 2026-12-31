# Supply an approved digest instead of the development base tag in release builds.
ARG BASE=debian:bookworm-slim
FROM ${BASE}
RUN apt-get update && apt-get install --no-install-recommends -y ffmpeg python3 tmux xterm xvfb x11vnc openbox fonts-dejavu-core git ca-certificates \
  && apt-get clean && rm -rf /var/lib/apt/lists/*
# Optional CPU rendering image. The controller only offers it after probing the binary.
ARG WITH_BLENDER=0
RUN if [ "$WITH_BLENDER" = 1 ]; then apt-get update && apt-get install --no-install-recommends -y blender \
  && apt-get clean && rm -rf /var/lib/apt/lists/*; else test "$WITH_BLENDER" = 0; fi
# The venv contains an offline installer. Package bytes must be supplied explicitly.
RUN apt-get update && apt-get install --no-install-recommends -y python3-venv \
  && apt-get clean && rm -rf /var/lib/apt/lists/*
# tmux and login shells need a matching passwd entry on a minimal Debian base.
RUN (getent group 1000 >/dev/null || echo 'ninoid:x:1000:' >> /etc/group) \
 && (getent passwd 1000 >/dev/null || echo 'ninoid:x:1000:1000:Ninoid:/tmp/home:/bin/bash' >> /etc/passwd)
# Only an explicitly leased, named development volume overlays this directory.
RUN install -d -m 0700 -o 1000 -g 1000 /workspace
COPY --chmod=0555 ninoid-guest /ninoid-guest
RUN ln -s /ninoid-guest /usr/local/bin/ninoid-service \
 && ln -s /ninoid-guest /usr/local/bin/ninoid-schedule \
 && ln -s /ninoid-guest /usr/local/bin/ninoid-fetch
LABEL ninoid.guest="compute-v1" ninoid.workloads="1"
USER 1000:1000
WORKDIR /tmp
ENTRYPOINT ["/ninoid-guest"]
