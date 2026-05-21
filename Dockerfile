FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    TEMPO_HOME=/root/.tempo

RUN apt-get update && apt-get install -y --no-install-recommends \
        bash curl gnupg ca-certificates tzdata \
    && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y nodejs \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://tempo.xyz/install | bash \
    && ln -s /root/.tempo/bin/tempo /usr/local/bin/tempo

WORKDIR /app

CMD ["node", "scripts/scheduler.mjs"]
