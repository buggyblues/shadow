FROM node:24-alpine
COPY worker.mjs /opt/shadow/harness.mjs
USER 1000:1000
WORKDIR /tmp
CMD ["node","/opt/shadow/harness.mjs"]
