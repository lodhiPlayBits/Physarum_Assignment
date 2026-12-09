import json
import pathlib

import pytest

from canonical_action import action_hash, canonical_json

VECTORS = json.loads((pathlib.Path(__file__).parent / "contracts" / "approval-hash-vectors.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("v", VECTORS, ids=[v["name"] for v in VECTORS])
def test_python_matches_shared_vectors(v):
    assert canonical_json(v["action"]) == v["canonical"]
    assert action_hash(v["action"]) == v["sha256"]


def test_first_vector_canonical_form_written_by_hand():
    assert VECTORS[0]["canonical"] == (
        '{"args":{"amount_minor":"5000","currency":"EUR","order_id":"ORD-1001"},'
        '"policy_version":"2026-12-01","subject":"conv-42","target":"order/ORD-1001",'
        '"tenant_id":"t-a","tool":"issue_refund"}'
    )


def test_key_order_does_not_matter_but_amount_does():
    assert VECTORS[0]["sha256"] == VECTORS[1]["sha256"]
    assert VECTORS[0]["sha256"] != VECTORS[2]["sha256"]


def test_floats_are_refused():
    with pytest.raises(ValueError):
        canonical_json({"amount": 50.0})


def test_key_sort_is_utf16_like_javascript():
    # By code point U+FF61 sorts before U+1F600; in UTF-16 the emoji (0xD83D...) sorts first, as in JS:
    # node -e 'console.log(Object.keys({"｡":2,"\u{1F600}":1}).sort())'  ->  [ '😀', '｡' ]
    assert sorted(["｡", "\U0001F600"]) == ["｡", "\U0001F600"]  # Python's default would differ
    assert canonical_json({"｡": 2, "\U0001F600": 1}) == '{"\U0001F600":1,"｡":2}'
