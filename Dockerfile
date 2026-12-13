FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    PORT=4321 \
    DATA_DIR=/app/data

# PDF 文本抽取优先用 poppler；其它格式走零依赖内置解析
RUN apt-get update \
 && apt-get install -y --no-install-recommends poppler-utils webp \
 && rm -rf /var/lib/apt/lists/*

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
