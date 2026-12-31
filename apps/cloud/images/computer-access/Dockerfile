FROM node:24-bookworm-slim AS locale
RUN apt-get update -qq && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends locales && \
    localedef --no-archive -i zh_CN -f UTF-8 /zh_CN.utf8

FROM node:24-bookworm-slim
ARG BROWSER=chromium
# Debian slim excludes translations by default. Only include the desktop locale.
RUN set -eu; case "$BROWSER" in \
      chromium) packages="chromium" ;; \
      none) packages="" ;; \
      *) echo "Expected BROWSER=chromium or BROWSER=none" >&2; exit 2 ;; \
    esac; \
    echo 'path-include=/usr/share/locale/zh_CN/*' > /etc/dpkg/dpkg.cfg.d/zz-ninoid; \
    apt-get update -qq; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      python3 python3-venv git ca-certificates libxtst6 tigervnc-standalone-server \
      dbus-daemon dbus-x11 xauth xdotool x11-utils xsettingsd openbox hsetroot tint2 picom \
      nautilus xfce4-terminal mousepad xfce4-appfinder adwaita-icon-theme librsvg2-common \
      fonts-dejavu-core fonts-inter fonts-noto-cjk $packages; \
    rm -rf /var/lib/apt/lists/*; mkdir -p /work; \
    test -s /usr/share/locale/zh_CN/LC_MESSAGES/nautilus.mo; \
    if [ "$BROWSER" = chromium ]; then test -x /usr/bin/chromium; fi
COPY --from=locale /zh_CN.utf8/ /usr/lib/locale/zh_CN.utf8/
COPY browser.py /opt/browser.py
COPY browser_pipe.py /opt/browser_pipe.py
RUN if [ "$BROWSER" = chromium ]; then \
      chmod 0755 /opt/browser.py && \
      ln -s /opt/browser.py /usr/local/bin/browser && \
      ln -s /opt/browser.py /usr/local/bin/chromium; \
    fi
COPY desktop/ /opt/desktop/
RUN chmod -R a+rX /opt/desktop && chmod 0555 /opt/desktop/activate /opt/desktop/session && \
    /bin/sh /opt/desktop/install
LABEL shadow.browser=$BROWSER shadow.desktop=ninoid
COPY bridge.py /opt/bridge.py
COPY egress.py /opt/egress.py
COPY home.py /opt/home.py
COPY computer_tools.py /opt/computer_tools.py
RUN chmod 0444 /opt/computer_tools.py /opt/home.py /opt/browser_pipe.py /opt/bridge.py /opt/egress.py
ENV LANG=C.UTF-8 HOME=/tmp/home DISPLAY=:1 TERM=xterm-256color PYTHONDONTWRITEBYTECODE=1 \
    XDG_RUNTIME_DIR=/tmp/runtime XAUTHORITY=/tmp/runtime/Xauthority
WORKDIR /work
USER 1000:1000
CMD ["python3","/opt/bridge.py","desktop"]
