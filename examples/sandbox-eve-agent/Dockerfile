# The image of an eve agent on Ratel, written by ratel init.
# ratel-eve (@ratel-ai/eve) starts `eve start` and answers Ratel runs on $PORT.
FROM node:24-slim
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY . .
RUN ./node_modules/.bin/eve build
RUN chown -R node:node /app
USER node
ENV NODE_ENV=production
EXPOSE 8080
CMD ["./node_modules/.bin/ratel-eve"]
