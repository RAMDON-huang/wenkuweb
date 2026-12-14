FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    PORT=4321 \
    DATA_DIR=/app/data

# PDF 文本抽取优先用 poppler；同步应用 Debian 安全更新，并移除生产运行时不需要的 npm/yarn/corepack 以缩小镜像并消除其自带依赖漏洞
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends poppler-utils webp \
 && rm -rf /var/lib/apt/lists/* \
           /usr/local/lib/node_modules/npm \
           /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY package.json server.js docker-entrypoint.sh ./
COPY server ./server
COPY public ./public
COPY tools ./tools
COPY samples ./samples

RUN chmod +x /app/docker-entrypoint.sh \
 && mkdir -p /app/data \
 && chown -R node:node /app

USER node
VOLUME ["/app/data"]
EXPOSE 4321

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4321)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "server.js"]
