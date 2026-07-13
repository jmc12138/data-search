# syntax=docker/dockerfile:1
# data-search 运行镜像 —— 双栈：
#   1) Node 22：爬取 / 标注 / 数据集（playwright + better-sqlite3 + openai/undici）
#   2) Python：五头分类微调（torch + transformers + peft）
# GPU 训练在裸机跑（见 training/requirements.txt 注释：CUDA torch 宿主直装绕过 docker）；
# 本镜像装 CPU torch，容器内可跑 CPU 推理 / smoke / 小规模训练。

# 国内构建加速 ARG（境外构建时传空覆盖即可，如 --build-arg NPM_REGISTRY=）
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG PIP_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple

FROM node:22-bookworm

ARG NPM_REGISTRY
ARG PIP_INDEX
ENV PIP_INDEX=${PIP_INDEX}

# ---- 系统依赖：Python + Playwright 运行时库 + 中文字体 + native 构建工具 ----
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-pip python3-venv \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
      libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
      libgbm1 libasound2 libpango-1.0-0 libcairo2 \
      fonts-wqy-zenhei fonts-noto-cjk \
      git curl ca-certificates \
      && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# ---- Node 依赖（先装，利用层缓存）----
COPY package*.json .npmrc ./
RUN npm config set registry "$NPM_REGISTRY" \
 && npm ci --legacy-peer-deps \
 && npx playwright install --with-deps chromium

# ---- Python ML 栈：torch(CPU) 单独装，其余走镜像源 ----
RUN pip3 install --no-cache-dir --break-system-packages \
      torch --index-url https://download.pytorch.org/whl/cpu
RUN pip3 install --no-cache-dir --break-system-packages \
      -i "$PIP_INDEX" \
      transformers accelerate peft scikit-learn safetensors numpy modelscope sentencepiece

# ---- 源码 + TS 构建 ----
COPY . .
RUN npm run build

ENV NODE_ENV=production
# 运行方式由调用方决定，例：
#   docker run --rm -e DEEPSEEK_API_KEY=... data-search node dist/cli.js ...
#   docker run --rm data-search python3 training/train.py --mode lora ...
CMD ["bash"]
