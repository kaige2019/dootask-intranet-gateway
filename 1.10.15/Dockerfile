FROM node:20-alpine

WORKDIR /app
COPY app/ /app/

ENV PORT=8080
ENV BASE_PATH=/apps/gateway

RUN mkdir -p /app/data
EXPOSE 8080

CMD ["node", "/app/server.js"]
