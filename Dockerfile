# One container: Flask (public, $PORT) + Asad MD + WhatsApp Agents bot (background)
FROM node:22-slim AS nodedeps
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app/asad-md
COPY asad-md/package.json ./
# Messenger library install: build tools only live in this throw-away stage
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --omit=dev
RUN npm install --omit=dev --no-save @dongdev/fca-unofficial@^4.0.3 \
    || npm install --omit=dev --no-save --ignore-scripts @dongdev/fca-unofficial@^4.0.3 \
    || echo "[build] WARNING: Messenger library could not be installed"
RUN node -e "try{require('@dongdev/fca-unofficial');console.log('[build] Messenger library OK')}catch(e){console.log('[build] WARNING Messenger library missing: '+e.message)}"

FROM python:3.12-slim
COPY --from=node:22-slim /usr/local/bin/node /usr/local/bin/node
# ffmpeg is used by +SendVoiceAll to merge voice notes
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
ENV PYTHONUNBUFFERED=1
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# WhatsApp Agents bot (ChatGPT on WhatsApp) lives in its own virtualenv
COPY whatsapp-bot/ whatsapp-bot/
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir requests \
    && if [ -f whatsapp-bot/requirements.txt ]; then /opt/venv/bin/pip install --no-cache-dir -r whatsapp-bot/requirements.txt; \
       else echo "WARNING: whatsapp-bot/requirements.txt missing - trying plain whagent"; /opt/venv/bin/pip install --no-cache-dir whagent || echo "WARNING: whagent could not be installed"; fi
COPY . .
COPY --from=nodedeps /app/asad-md/node_modules ./asad-md/node_modules
RUN chmod +x start.sh
CMD ["./start.sh"]
