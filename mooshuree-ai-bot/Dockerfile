# One image for the API, the worker and the schema push (the command differs per service).
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

# Used only by the one-shot "migrate" service: schema push (drizzle-kit is a dev dependency), then seed departments.
FROM build AS migrate
CMD ["sh", "-c", "npx drizzle-kit push --force && node dist/loaders/department.loader.js"]

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
CMD ["npm", "run", "start"]
