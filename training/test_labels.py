import json
import os
import tempfile
import unittest
from pathlib import Path

from training.chunker import chunk_text, split_units
from training.labels import DIMS, NULL_VALUE, PARENT_HEAD, LabelMap, load_label2id, normalize_prediction


SCHEMA = {
    "labels": {
        "is_asset": {"type": "single", "nullable": False, "classes": ["false", "true"]},
        "asset_type": {"type": "single", "nullable": True, "classes": ["instance", "software"]},
        "is_discovery": {"type": "single", "nullable": False, "classes": ["false", "true"]},
        "discovery_type": {"type": "single", "nullable": True, "classes": ["blog", "directory", "forum"]},
        "role": {"type": "single", "nullable": True, "classes": ["article", "code_repo", "other"]},
    }
}


class LabelMapTest(unittest.TestCase):
    def test_new_five_dimensions(self):
        lm = LabelMap(SCHEMA)
        self.assertEqual(tuple(lm.dims), DIMS)
        self.assertEqual(lm.encode("is_asset", True), 1)
        self.assertEqual(lm.decode("is_discovery", 0), False)

    def test_nullable_heads_use_ignore_index(self):
        lm = LabelMap(SCHEMA)
        self.assertEqual(lm.encode("asset_type", None), NULL_VALUE)
        self.assertEqual(lm.encode("discovery_type", None), NULL_VALUE)
        self.assertEqual(lm.encode("role", None), NULL_VALUE)

    def test_schema_roundtrip_and_order_hash(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "label2id.json")
            with open(path, "w", encoding="utf-8") as f:
                json.dump(SCHEMA, f)
            lm = load_label2id(path)
            self.assertEqual(LabelMap(lm.to_schema()).class_order_hash, lm.class_order_hash)

    def test_prediction_respects_parent_boolean_heads(self):
        self.assertEqual(
            normalize_prediction({
                "is_asset": False,
                "asset_type": "software",
                "is_discovery": False,
                "discovery_type": "blog",
                "role": "article",
            }),
            {
                "is_asset": False,
                "asset_type": None,
                "is_discovery": False,
                "discovery_type": None,
                "role": "article",
            },
        )



class SharedContractTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.contract = json.loads(
            (
                Path(__file__).resolve().parents[1]
                / "contracts"
                / "label-contract.json"
            ).read_text(encoding="utf-8")
        )

    def test_label_contract_matches_python_runtime_constants(self):
        self.assertEqual(tuple(self.contract["dimensions"]), DIMS)
        self.assertEqual(self.contract["null_value"], NULL_VALUE)
        self.assertEqual(self.contract["boolean_classes"], ["false", "true"])
        self.assertEqual(self.contract["parents"], PARENT_HEAD)
        label_map = LabelMap({"labels": self.contract["labels"]})
        self.assertEqual(label_map.dimensions, DIMS)
        self.assertEqual(label_map.encode("is_asset", False), 0)
        self.assertEqual(label_map.encode("is_asset", True), 1)
        self.assertEqual(label_map.encode("asset_type", None), NULL_VALUE)

    def test_shared_sentence_splitting_cases(self):
        for case in self.contract["chunking"]["split_cases"]:
            units = split_units(case["text"])
            self.assertEqual(units, case["units"])
            self.assertEqual("".join(units), case["text"])

    def test_shared_non_oversize_packing_cases(self):
        class CharacterTokenizer:
            @staticmethod
            def encode(text, add_special_tokens=False):
                return list(text)

        tokenizer = CharacterTokenizer()
        for case in self.contract["chunking"]["pack_cases"]:
            chunks = chunk_text(case["text"], tokenizer, case["budget"])
            self.assertEqual(chunks, case["chunks"])
            self.assertEqual("".join(chunks), case["text"])


if __name__ == "__main__":
    unittest.main()
