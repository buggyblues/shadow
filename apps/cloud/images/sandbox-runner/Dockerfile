FROM node:24-alpine
ENV HOME=/home/shadow
RUN mkdir -p /home/shadow/.sandbox /workspace /var/log/shadowob \
    && chown -R 1000:1000 /home/shadow /workspace /var/log/shadowob
COPY apps/cloud/images/sandbox-runner/host.mjs /opt/shadow/host.mjs
USER 1000:1000
WORKDIR /workspace
EXPOSE 3100
CMD ["node", "/opt/shadow/host.mjs"]
