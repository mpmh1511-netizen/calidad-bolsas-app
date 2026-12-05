FROM node:20-alpine

WORKDIR /app

COPY package.json ./
COPY server_portable.js ./
COPY app_portable.html ./
COPY index.html ./
COPY cliente_walmart.html ./
COPY cliente_mcdonalds.html ./
COPY db.json* ./

ENV PORT=8080
EXPOSE 8080

CMD ["node", "server_portable.js"]
