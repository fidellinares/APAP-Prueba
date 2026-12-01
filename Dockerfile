FROM node:24.11.1-bookworm-slim AS node
FROM python:3.12.12-slim-bookworm AS python
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /workspace
COPY requirements.txt .
RUN python -m pip install --no-cache-dir -r requirements.txt

FROM python AS sut
COPY app app
EXPOSE 8000
CMD ["python", "-m", "app.serve", "--host", "0.0.0.0"]

FROM python AS qa
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN apt-get update && apt-get install -y --no-install-recommends libstdc++6 libatomic1 \
    && apt-get clean \
    && ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright QA_PYTHON=/usr/local/bin/python
COPY package.json package-lock.json ./
RUN npm ci && npx --no-install playwright install --with-deps chromium
COPY . .
