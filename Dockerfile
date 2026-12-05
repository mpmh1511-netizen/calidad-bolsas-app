FROM node:20-alpine

WORKDIR /app

COPY . .

ENV PORT=8080
EXPOSE 8080

CMD ["sh", "-c", "DIR=$(dirname $(find /app -name 'server_portable.js' | head -n 1)) && echo \"Iniciando desde: $DIR\" && cd \"$DIR\" && node server_portable.js"]