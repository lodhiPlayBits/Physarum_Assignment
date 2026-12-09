"""
E5: the Python half of the approval hash. ABCA's PreToolUse hook (agent/src/hooks.py) is Python, the
approve API (cdk/src/handlers/approve-task.ts) is TypeScript, and both must compute the same action_hash.
Both are tested against contracts/approval-hash-vectors.json (same precedent as ABCA's contracts/ua-vectors.json).
"""
from __future__ import annotations

import hashlib
import json
from typing import Any


def canonical_json(value: Any) -> str:
    """JCS rules for the allowed subset: keys sorted by UTF-16 code units, no whitespace, integers only."""
    if value is None or isinstance(value, (bool, str)):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, int):
        if abs(value) > 2**53 - 1:
            raise ValueError(f"only safe integers are allowed in an action, got {value}")
        return str(value)
    if isinstance(value, float):
        raise ValueError(f"floats are not allowed in an action, got {value}; use an integer string for money")
    if isinstance(value, list):
        return "[" + ",".join(canonical_json(v) for v in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value, key=lambda k: k.encode("utf-16-be"))  # JS sort order, not Python's code-point order
        return "{" + ",".join(f"{json.dumps(k, ensure_ascii=False)}:{canonical_json(value[k])}" for k in keys) + "}"
    raise ValueError(f"unsupported type {type(value).__name__}")


def action_hash(action: dict[str, Any]) -> str:
    return hashlib.sha256(canonical_json(action).encode("utf-8")).hexdigest()


if __name__ == "__main__":  # regenerate the vectors file from its inputs
    import pathlib
    here = pathlib.Path(__file__).parent / "contracts"
    inputs = json.loads((here / "approval-hash-vectors.input.json").read_text(encoding="utf-8"))
    out = [{**v, "canonical": canonical_json(v["action"]), "sha256": action_hash(v["action"])} for v in inputs]
    (here / "approval-hash-vectors.json").write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {len(out)} vectors")
