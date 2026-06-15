FROM node:22-bookworm

ENV DEBIAN_FRONTEND=noninteractive
ENV NODE_ENV=development
ENV PYTHONUNBUFFERED=1
ENV PIP_BREAK_SYSTEM_PACKAGES=1
ENV PUPPETEER_SKIP_DOWNLOAD=true
ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium
ENV PLAYWRIGHT_BROWSERS_PATH=/root/.cache/ms-playwright

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    zsh \
    curl \
    wget \
    git \
    ca-certificates \
    gnupg \
    unzip \
    zip \
    tar \
    xz-utils \
    jq \
    yq \
    nano \
    vim \
    less \
    file \
    tree \
    rsync \
    openssh-client \
    build-essential \
    pkg-config \
    cmake \
    make \
    gcc \
    g++ \
    python3 \
    python3-pip \
    python3-venv \
    python3-dev \
    pipx \
    ffmpeg \
    imagemagick \
    graphicsmagick \
    poppler-utils \
    ghostscript \
    pandoc \
    tesseract-ocr \
    tesseract-ocr-spa \
    tesseract-ocr-eng \
    fonts-liberation \
    fonts-dejavu \
    fonts-noto \
    fonts-noto-color-emoji \
    fontconfig \
    chromium \
    libnss3 \
    libdbus-1-3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
    libpangocairo-1.0-0 \
    libpango-1.0-0 \
    libcairo2 \
    libx11-xcb1 \
    libxshmfence1 \
    && rm -rf /var/lib/apt/lists/*

RUN corepack enable && \
    corepack prepare pnpm@latest --activate && \
    npm install -g npm@latest

RUN npm install -g \
    typescript \
    tsx \
    vite \
    create-vite \
    @remotion/cli \
    remotion \
    playwright \
    puppeteer \
    sharp-cli \
    svgo \
    prettier \
    eslint \
    nodemon \
    serve \
    http-server

RUN npx playwright install chromium --with-deps

RUN pip3 install --no-cache-dir \
    requests \
    beautifulsoup4 \
    lxml \
    html5lib \
    pandas \
    numpy \
    pillow \
    opencv-python-headless \
    matplotlib \
    moviepy \
    pydub \
    openpyxl \
    python-docx \
    pypdf \
    pdfplumber \
    reportlab \
    markdown \
    jinja2 \
    fastapi \
    uvicorn \
    rich \
    typer \
    ipython

RUN mkdir -p /data/workspaces

RUN mkdir -p /opt/remotion-preload && \
    cd /opt/remotion-preload && \
    pnpm init && \
    pnpm add remotion @remotion/cli && \
    pnpm exec remotion browser ensure || true

WORKDIR /data/workspaces

CMD ["bash"]