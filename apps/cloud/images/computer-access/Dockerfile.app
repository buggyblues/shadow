FROM node:24-alpine
RUN apk add --no-cache python3 py3-pip && mkdir -p /work
COPY bridge.py /opt/bridge.py
COPY application.mjs /opt/application.mjs
ENV HOME=/tmp/home PYTHONDONTWRITEBYTECODE=1
WORKDIR /work
USER 1000:1000
LABEL shadow.application="2"
ENTRYPOINT ["node","/opt/application.mjs"]
