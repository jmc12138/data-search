"""Triton Python backend：加载训练产物（encoder + 5 分类头）做页面分类。

Triton 的 dynamic batching 把并发请求攒成一个 batch 交给 execute()，这里拍平所有
TEXT 输入调 training/predict.py 的 predict_texts（整 batch 一次 GPU 前向），再按
请求边界拆回响应。输出 LABEL 是五维标签的 JSON 字符串（同 serve.py /classify 的响应体）。

环境变量：
    QWEN_RUN_DIR       训练产物目录（config.json / label2id.json / trainable_state.pt）
    QWEN_TRAINING_DIR  仓库 training/ 目录（含 predict.py / runtime.py 等），默认
                       /opt/datasearch/training（Dockerfile 已 COPY 到该处）
"""
import json
import os
import sys

import numpy as np
import triton_python_backend_utils as pb_utils

DEFAULT_RUN_DIR = "/data/datasearch-models/qwen4b-lora-v1-merged"
DEFAULT_TRAINING_DIR = "/opt/datasearch/training"


class TritonPythonModel:
    def initialize(self, args):
        training_dir = os.environ.get("QWEN_TRAINING_DIR", DEFAULT_TRAINING_DIR)
        if training_dir not in sys.path:
            sys.path.insert(0, training_dir)
        from predict import predict_texts
        from runtime import load_inference_run

        self._predict_texts = predict_texts
        run_dir = os.environ.get("QWEN_RUN_DIR", DEFAULT_RUN_DIR)
        self._runtime = load_inference_run(run_dir)

    def execute(self, requests):
        texts: list[str] = []
        counts: list[int] = []
        for request in requests:
            tensor = pb_utils.get_input_tensor_by_name(request, "TEXT")
            values = tensor.as_numpy().reshape(-1)
            decoded = [
                value.decode("utf-8", errors="replace") if isinstance(value, bytes) else str(value)
                for value in values
            ]
            if not decoded:
                raise pb_utils.TritonModelException("TEXT input is empty")
            counts.append(len(decoded))
            texts.extend(decoded)

        labels = self._predict_texts(texts, self._runtime)

        responses = []
        offset = 0
        for count in counts:
            payload = np.array(
                [
                    json.dumps(label, ensure_ascii=False).encode("utf-8")
                    for label in labels[offset:offset + count]
                ],
                dtype=np.object_,
            ).reshape(count, 1)
            responses.append(
                pb_utils.InferenceResponse(output_tensors=[pb_utils.Tensor("LABEL", payload)])
            )
            offset += count
        return responses
