# Single always-on instance: Next.js + in-process Chromium (APP_MODE=server).
# Deployed on Azure Container Apps (see README "Deployment"); port 7860 is a leftover from the first
# Hugging Face plan and is kept. Works on any container host. Secrets come from the host's secret
# settings, never from the image.
FROM node:22-bookworm-slim

ENV NEXT_TELEMETRY_DISABLED=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

# Chromium + its system libraries (needs root for apt).
RUN npx playwright install --with-deps chromium && chmod -R a+rX /ms-playwright

COPY . .
RUN npm run build && chown -R node:node /app

# Containers typically lack the user namespaces Chromium's sandbox needs; the container boundary and the
# egress guard remain. Remove CHROMIUM_NO_SANDBOX if your host supports the sandbox.
ENV NODE_ENV=production \
    APP_MODE=server \
    CHROMIUM_NO_SANDBOX=1 \
    PORT=7860

USER node
EXPOSE 7860
CMD ["npm", "run", "start:server"]
