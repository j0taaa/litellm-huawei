FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json vite.config.ts ./
COPY src ./src
RUN npm run build

FROM node:24-alpine AS runtime
WORKDIR /app
ARG VITE_LITELLM_UI_URL
ENV NODE_ENV=production VITE_LITELLM_UI_URL=${VITE_LITELLM_UI_URL}
COPY package*.json ./
RUN npm ci --omit=dev && install -d -o node -g node /app/generated
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3001
CMD ["node", "dist/server/server/index.js"]
