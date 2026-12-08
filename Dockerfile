FROM node:24-alpine
WORKDIR /app
COPY server.js ./
COPY public ./public
ENV PORT=3000 DATA_DIR=/data TZ=Europe/Berlin
VOLUME /data
EXPOSE 3000
CMD ["node", "--no-warnings", "server.js"]
