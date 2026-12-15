FROM node:22.24.0-alpine
WORKDIR /app
COPY package.json LICENSE PRIVACY.md THIRD_PARTY_NOTICES ./
COPY src ./src
COPY config ./config
COPY bin ./bin
COPY examples ./examples
USER node
ENV HOST=0.0.0.0 PORT=3426 \
    GATEWAY_QUOTA_FILE=/home/node/.tfm/quotas.sqlite \
    GATEWAY_PLUGIN_DIR=/home/node/.tfm/plugins \
    NPM_CONFIG_CACHE=/tmp/npm
RUN mkdir -p /home/node/.tfm/plugins
EXPOSE 3426
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "bin/server.js"]
