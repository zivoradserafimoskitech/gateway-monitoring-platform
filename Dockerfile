# All-in-one demo image: MariaDB, an MQTT broker, device simulators, sample data
# and the application in one container. For showing the product, not for running
# it — the production image is ./Dockerfile.server.
#
#   docker build -t volttrade-demo . && docker run --rm -p 3000:3000 volttrade-demo
#
# With DATABASE_URL set, only the application starts, against that database.
FROM node:22-alpine
RUN apk add --no-cache mariadb mariadb-client bash
WORKDIR /app
# devDependencies included: the simulators and sample data run through tsx.
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
ENV NODE_ENV=production
EXPOSE 3000
CMD ["bash", "scripts/demo-entrypoint.sh"]
