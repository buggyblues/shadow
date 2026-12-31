ARG CADDY_IMAGE=caddy:2-alpine
FROM ${CADDY_IMAGE}
COPY Caddyfile /etc/caddy/Caddyfile
RUN API_HOST=api.ninoid.test HUB_HOST=hub.ninoid.test COMMUNITY_HOST=community.ninoid.test STUDIO_HOST=studio.ninoid.test caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
