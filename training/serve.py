#!/usr/bin/env python3
"""Qwen4B 分类服务：把训练产物（encoder + 5 分类头）包成一个 HTTP 服务。

data-search 的 Node 侧（src/classification/qwen-classifier.ts）POST 页面文本，
这里加载一次 run 目录，逐请求跑 predict.py 的 `predict_text`（逐块编码 → mean-pool →
每维 argmax 解码），返回五维标签。这不是生成式补全——vLLM/chat 接口调不到分类头，
所以必须用本脚本承载。

启动（run 目录含 config.json / label2id.json / trainable_state.pt）：
    QWEN_RUN_DIR=/data/datasearch-models/qwen4b-lora-v1-merged \
        python3 training/serve.py --host 0.0.0.0 --port 8000

契约：
    POST /classify  {"domain": "...", "title": "...", "text": "..."}
        → {"is_asset": bool, "asset_type": str|null, "is_discovery": bool,
           "discovery_type": str|null, "role": str|null, "confidence": 0~1}
    GET  /health    → {"status": "ok", "run_dir": "...", "dimensions": [...]}

鉴权：环境变量 QWEN_API_KEY 非空时，/classify 必须带 Authorization: Bearer <key>，否则 401。
"""
from __future__ import annotations

import argparse
import hmac
import os
import threading

try:
    from .predict import predict_text
    from .runtime import load_inference_run
except ImportError:
    from predict import predict_text
    from runtime import load_inference_run

# 请求模型必须放模块作用域：顶部 `from __future__ import annotations` 使注解字符串化，
# FastAPI 用 get_type_hints 按模块全局解析 endpoint 的参数注解；若定义在 build_app 局部，
# "ClassifyRequest" 在模块全局找不到 → req 被降级为 query 参数 → POST body 进来 422。
from pydantic import BaseModel

DEFAULT_RUN_DIR = "/data/datasearch-models/qwen4b-lora-v1-merged"


class ClassifyRequest(BaseModel):
    text: str
    domain: str | None = None
    title: str | None = None


def build_app(run_dir: str):
    from fastapi import FastAPI, Header, HTTPException

    runtime = load_inference_run(run_dir)
    _, label_map, *_ = runtime
    # 模型/张量前向非线程安全（batch=1），用锁串行化；FastAPI 把同步 def 放线程池跑。
    lock = threading.Lock()
    # 可选 Bearer 鉴权：设了 QWEN_API_KEY 就必须带 Authorization: Bearer <key>。
    api_key = os.environ.get("QWEN_API_KEY", "").strip()

    app = FastAPI(title="qwen4b page classifier")

    @app.get("/health")
    def health() -> dict:
        return {"status": "ok", "run_dir": run_dir, "dimensions": list(label_map.dimensions)}

    @app.post("/classify")
    def classify(req: ClassifyRequest, authorization: str | None = Header(default=None)) -> dict:
        # 常时比较，避免逐字节短路的时序侧信道。
        if api_key and not hmac.compare_digest(authorization or "", f"Bearer {api_key}"):
            raise HTTPException(status_code=401, detail="invalid or missing bearer token")
        with lock:
            return predict_text(req.text, runtime)

    return app


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--run",
        default=os.environ.get("QWEN_RUN_DIR", DEFAULT_RUN_DIR),
        help="训练产物目录（config.json / label2id.json / trainable_state.pt）",
    )
    parser.add_argument("--host", default=os.environ.get("QWEN_HOST", "0.0.0.0"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("QWEN_PORT", "8000")))
    return parser.parse_args()


def main() -> None:
    import uvicorn

    args = parse_args()
    app = build_app(args.run)
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
