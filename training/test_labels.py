import json
import os
import tempfile
import unittest

from training.labels import DIMS, NULL_VALUE, LabelMap, load_label2id, normalize_prediction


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



if __name__ == "__main__":
    unittest.main()
