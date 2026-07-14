import json
import os
import tempfile
import unittest

import numpy as np
import torch

from training.config import TrainConfig
from training.data import TokenBudgetBatchSampler, load_jsonl, select_chunks
from training.metrics import compute_metrics
from training.model import hierarchical_loss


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



if __name__ == "__main__":
    unittest.main()
