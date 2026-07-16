# syntax=docker/dockerfile:1
# Qwen4B 分类服务的 Triton 推理镜像。
# 构建（在仓库根目录）：
#   docker build -f training/triton/Dockerfile -t datasearch-qwen-triton .
# 境外构建传空覆盖国内镜像源：--build-arg PIP_INDEX=

ARG PIP_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple

FROM nvcr.io/nvidia/tritonserver:24.05-py3

ARG PIP_INDEX

# Triton 镜像不带 torch/transformers；CUDA torch 走官方 cu124 轮子。
RUN pip3 install --no-cache-dir \
      torch --index-url https://download.pytorch.org/whl/cu124
RUN pip3 install --no-cache-dir \
      ${PIP_INDEX:+-i "$PIP_INDEX"} \
      transformers accelerate peft safetensors numpy sentencepiece

# 训练/推理代码（predict.py / runtime.py / chunker.py ...）+ Triton 模型仓库
COPY training /opt/datasearch/training
ENV QWEN_TRAINING_DIR=/opt/datasearch/training

CMD ["tritonserver", "--model-repository=/opt/datasearch/training/triton/model_repository"]
