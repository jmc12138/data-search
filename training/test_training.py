import json
import os
import tempfile
import unittest
from types import SimpleNamespace

import numpy as np
import torch

from training.config import TrainConfig
from training.data import PageCollator, TokenBudgetBatchSampler, load_jsonl, select_chunks
from training.evaluation import evaluate_model
from training.metrics import compute_metrics
from training.model import HierarchicalPageClassifier, hierarchical_loss
from training.runtime import (
    configure_inference_model,
    configure_training_model,
    precision_dtype,
)
from training.train import class_weights, save_best
from training.predict import build_prediction_sample, predict_texts


class TrainingPipelineTest(unittest.TestCase):
    def test_head_tail_keeps_both_ends(self):
        self.assertEqual(
            select_chunks(["a", "b", "c", "d", "e"], 3, "head_tail"),
            ["a", "b", "e"],
        )

    def test_token_budget_uses_chunk_padding_cost(self):
        sampler = TokenBudgetBatchSampler(
            shapes=[(3, 100), (3, 100)],
            max_tokens=500,
            max_docs=8,
            seed=1,
            shuffle=False,
        )
        self.assertEqual(list(sampler), [[0], [1]])

    def test_training_modes_share_one_runtime_configuration(self):
        class FakeModel:
            def __init__(self):
                self.encoder = "base"
                self.events = []

            def freeze_encoder(self):
                self.events.append("frozen")

            def enable_gradient_checkpointing(self):
                self.events.append("checkpointing")

        frozen = FakeModel()
        configure_training_model(
            frozen,
            SimpleNamespace(mode="frozen", gradient_checkpointing=True),
        )
        self.assertEqual(frozen.events, ["frozen", "checkpointing"])

        lora = FakeModel()
        configure_training_model(
            lora,
            SimpleNamespace(mode="lora", gradient_checkpointing=False),
            lambda model, cfg: model.events.append(cfg.mode),
        )
        self.assertEqual(lora.events, ["lora"])

        full = FakeModel()
        configure_training_model(
            full,
            SimpleNamespace(mode="full", gradient_checkpointing=False),
        )
        self.assertEqual(full.events, [])

    def test_inference_modes_only_rebuild_lora_adapters(self):
        class FakeModel:
            def __init__(self):
                self.events = []

        frozen = FakeModel()
        configure_inference_model(
            frozen,
            SimpleNamespace(mode="frozen"),
        )
        self.assertEqual(frozen.events, [])

        lora = FakeModel()
        configure_inference_model(
            lora,
            SimpleNamespace(mode="lora"),
            lambda model, cfg: model.events.append(cfg.mode),
        )
        self.assertEqual(lora.events, ["lora"])

        full = FakeModel()
        configure_inference_model(
            full,
            SimpleNamespace(mode="full"),
        )
        self.assertEqual(full.events, [])

    def test_package_import_path_is_used_by_class_weights(self):
        self.assertIsNone(class_weights(None, None, "none"))

    def test_saved_checkpoint_contains_only_trainable_parameters(self):
        class FakeModel(torch.nn.Module):
            def __init__(self):
                super().__init__()
                self.trainable = torch.nn.Parameter(torch.tensor([1.0]))
                self.frozen = torch.nn.Parameter(
                    torch.tensor([2.0]),
                    requires_grad=False,
                )

        class FakeAccelerator:
            is_main_process = True

            @staticmethod
            def unwrap_model(model):
                return model

            @staticmethod
            def save(state, path):
                torch.save(state, path)

        class FakeConfig:
            def __init__(self, out):
                self.out = out

            @staticmethod
            def to_dict():
                return {"mode": "frozen"}

        class FakeLabelMap:
            @staticmethod
            def to_schema():
                return {"dimensions": []}

        with tempfile.TemporaryDirectory() as directory:
            save_best(
                FakeModel(),
                FakeAccelerator(),
                FakeConfig(directory),
                FakeLabelMap(),
                {"summary": {}},
            )
            state = torch.load(
                os.path.join(directory, "trainable_state.pt"),
                weights_only=True,
            )
            self.assertEqual(list(state), ["trainable"])

    def test_precision_dtype_disables_half_precision_on_cpu(self):
        self.assertIs(precision_dtype(torch, "bf16"), torch.bfloat16)
        self.assertIs(precision_dtype(torch, "fp16"), torch.float16)
        self.assertIsNone(precision_dtype(torch, "bf16", "cpu"))

    def test_shared_evaluation_matches_perfect_predictions(self):
        dimensions = (
            "is_asset",
            "asset_type",
            "is_discovery",
            "discovery_type",
            "role",
        )
        logits = {
            dim: torch.tensor([[3.0, 0.0], [0.0, 3.0]])
            for dim in dimensions
        }

        class FakeModel:
            def __init__(self):
                self.evaluated = False

            def eval(self):
                self.evaluated = True

            def __call__(self, input_ids, attention_mask, chunk_counts):
                self.last_shapes = (
                    tuple(input_ids.shape),
                    tuple(attention_mask.shape),
                    tuple(chunk_counts.shape),
                )
                return logits

        batch = {
            "input_ids": torch.ones((2, 2), dtype=torch.long),
            "attention_mask": torch.ones((2, 2), dtype=torch.long),
            "chunk_counts": torch.ones(2, dtype=torch.long),
            "targets": {
                dim: torch.tensor([0, 1], dtype=torch.long)
                for dim in dimensions
            },
        }
        model = FakeModel()
        metrics, losses = evaluate_model(
            model,
            [batch],
            torch.device("cpu"),
            dimensions,
        )
        self.assertTrue(model.evaluated)
        self.assertEqual(model.last_shapes, ((2, 2), (2, 2), (2,)))
        self.assertEqual(metrics["summary"]["exact_match"], 1.0)
        self.assertEqual(losses, [])

    def test_child_loss_does_not_update_parent_head(self):
        class FakeEncoder(torch.nn.Module):
            def forward(self, input_ids, attention_mask):
                return SimpleNamespace(
                    last_hidden_state=torch.ones(
                        (input_ids.shape[0], input_ids.shape[1], 4),
                    ),
                )

        model = HierarchicalPageClassifier.__new__(
            HierarchicalPageClassifier,
        )
        torch.nn.Module.__init__(model)
        model.encoder = FakeEncoder()
        model.token_pooling = "mean"
        model.chunk_score = None
        model.dropout = torch.nn.Identity()
        model.heads = torch.nn.ModuleDict({
            "is_asset": torch.nn.Linear(4, 2),
            "asset_type": torch.nn.Linear(6, 2),
            "is_discovery": torch.nn.Linear(4, 2),
            "discovery_type": torch.nn.Linear(6, 3),
            "role": torch.nn.Linear(4, 2),
        })

        logits = model(
            torch.ones((1, 2), dtype=torch.long),
            torch.ones((1, 2), dtype=torch.long),
            torch.tensor([1]),
        )
        logits["asset_type"].sum().backward()

        self.assertIsNone(model.heads["is_asset"].weight.grad)
        self.assertIsNotNone(model.heads["asset_type"].weight.grad)

    def test_config_rejects_unknown_keys(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "config.json")
            with open(path, "w", encoding="utf-8") as file:
                json.dump({"unknown": 1}, file)
            with self.assertRaises(ValueError):
                TrainConfig.from_json(path)

    def test_config_loads_legacy_disagreement_weight(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "config.json")
            with open(path, "w", encoding="utf-8") as file:
                json.dump({
                    "disagreement_weighting": "learned",
                    "disagreement_initial_weight": 0.5,
                    "disagreement_min_weight": 0.1,
                    "disagreement_regularization": 1.0,
                    "disagreement_weight_learning_rate": 0.05,
                }, file)
            self.assertEqual(
                TrainConfig.from_json(path).disagreement_weight,
                0.5,
            )

    def test_jsonl_loader_does_not_split_unicode_line_separator(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "rows.jsonl")
            with open(path, "w", encoding="utf-8") as file:
                file.write(json.dumps({"text": "left\u2028right"}, ensure_ascii=False) + "\n")
                file.write(json.dumps({"text": "second"}, ensure_ascii=False) + "\n")
            self.assertEqual([row["text"] for row in load_jsonl(path)], ["left\u2028right", "second"])

    def test_prediction_sample_is_accepted_by_page_collator(self):
        sample = build_prediction_sample(
            [[1, 2, 3]],
            ("is_asset", "is_discovery"),
        )

        batch = PageCollator(0)([sample])

        self.assertEqual(batch["is_disagreement"].tolist(), [False])
        self.assertEqual(batch["chunk_counts"].tolist(), [1])

    def test_hierarchical_loss_ignores_null_children(self):
        logits = {
            "is_asset": torch.tensor([[0.0, 1.0]], requires_grad=True),
            "asset_type": torch.tensor([[1.0, 0.0]], requires_grad=True),
            "is_discovery": torch.tensor([[1.0, 0.0]], requires_grad=True),
            "discovery_type": torch.tensor([[1.0, 0.0, 0.0]], requires_grad=True),
            "role": torch.tensor([[1.0, 0.0]], requires_grad=True),
        }
        targets = {
            "is_asset": torch.tensor([1]),
            "asset_type": torch.tensor([-100]),
            "is_discovery": torch.tensor([0]),
            "discovery_type": torch.tensor([-100]),
            "role": torch.tensor([0]),
        }
        loss, per_head = hierarchical_loss(logits, targets)
        loss.backward()
        self.assertNotIn("asset_type", per_head)
        self.assertNotIn("discovery_type", per_head)
        self.assertIsNone(logits["asset_type"].grad)

    def test_disagreement_weight_reduces_noisy_sample_loss(self):
        base_logits = {
            "is_asset": torch.tensor(
                [[5.0, 0.0], [5.0, 0.0]],
                requires_grad=True,
            ),
            "asset_type": torch.tensor(
                [[1.0, 0.0], [1.0, 0.0]],
                requires_grad=True,
            ),
            "is_discovery": torch.tensor(
                [[5.0, 0.0], [5.0, 0.0]],
                requires_grad=True,
            ),
            "discovery_type": torch.tensor(
                [[1.0, 0.0, 0.0], [1.0, 0.0, 0.0]],
                requires_grad=True,
            ),
            "role": torch.tensor(
                [[5.0, 0.0], [5.0, 0.0]],
                requires_grad=True,
            ),
        }
        targets = {
            "is_asset": torch.tensor([0, 1]),
            "asset_type": torch.tensor([-100, -100]),
            "is_discovery": torch.tensor([0, 1]),
            "discovery_type": torch.tensor([-100, -100]),
            "role": torch.tensor([0, 1]),
        }
        equal_loss, _ = hierarchical_loss(base_logits, targets)
        weighted_loss, details = hierarchical_loss(
            base_logits,
            targets,
            is_disagreement=torch.tensor([False, True]),
            disagreement_weight=0.5,
        )
        weighted_loss.backward()
        self.assertLess(float(weighted_loss), float(equal_loss))
        self.assertNotIn("disagreement_weight", details)

    def test_metrics_mask_nullable_targets(self):
        predictions = {
            "is_asset": np.array([0, 1]),
            "asset_type": np.array([1, 1]),
            "is_discovery": np.array([0, 1]),
            "discovery_type": np.array([2, 1]),
            "role": np.array([0, 1]),
        }
        targets = {
            "is_asset": np.array([0, 1]),
            "asset_type": np.array([-100, 1]),
            "is_discovery": np.array([0, 1]),
            "discovery_type": np.array([-100, 1]),
            "role": np.array([0, 1]),
        }
        metrics = compute_metrics(predictions, targets)
        self.assertEqual(metrics["asset_type"]["support"], 1)
        self.assertEqual(metrics["summary"]["exact_match"], 1.0)

    def test_predict_texts_runs_one_forward_and_keeps_order(self):
        class FakeTokenizer:
            pad_token_id = 0

            def encode(self, text, add_special_tokens=False, truncation=False, max_length=None):
                ids = [ord(ch) % 100 + 1 for ch in text]
                if add_special_tokens:
                    ids = [1] + ids + [2]
                if max_length is not None:
                    ids = ids[:max_length]
                return ids

        class FakeLabelMap:
            dimensions = ("is_asset", "is_discovery")

            def decode(self, dim, index):
                return index == 1

        class FakeModel:
            def __init__(self):
                self.calls = 0

            def __call__(self, input_ids, attention_mask, chunk_counts):
                self.calls += 1
                pages = int(chunk_counts.shape[0])
                # 页 i 的 argmax = i % 2，验证输出顺序与输入一一对应。
                logits = torch.tensor(
                    [[1.0, 0.0] if page % 2 == 0 else [0.0, 1.0] for page in range(pages)]
                )
                return {"is_asset": logits, "is_discovery": logits}

        cfg = SimpleNamespace(max_seq_len=64, max_chunks=2, chunk_selection="head")
        model = FakeModel()
        runtime = (cfg, FakeLabelMap(), FakeTokenizer(), model, torch.device("cpu"))

        predictions = predict_texts(["页面一。", "", "page three."], runtime)

        self.assertEqual(model.calls, 1)
        self.assertEqual([p["is_asset"] for p in predictions], [False, True, False])
        # confidence = 各维 argmax softmax 概率均值，(0,1] 区间。
        for p in predictions:
            self.assertGreater(p["confidence"], 0)
            self.assertLessEqual(p["confidence"], 1)
        self.assertEqual(predict_texts([], runtime), [])


if __name__ == "__main__":
    unittest.main()
