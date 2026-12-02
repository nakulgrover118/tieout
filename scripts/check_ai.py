"""Run every sample through the REAL AI reader and compare with the expected decision.

    .venv\\Scripts\\python.exe scripts\\check_ai.py

Needs GEMINI_API_KEY in .env. Uses no database, so it does not touch run history.
"""
import json
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from dotenv import load_dotenv  # noqa: E402

from app.pipeline.runner import new_record, run_pipeline  # noqa: E402


def main():
    load_dotenv(ROOT / ".env")
    import os
    if not os.getenv("GEMINI_API_KEY", "").strip():
        sys.exit("No GEMINI_API_KEY found. Paste your key into the .env file first.")

    failures = 0
    for sample in json.loads((ROOT / "samples/manifest.json").read_text(encoding="utf-8")):
        record = run_pipeline((ROOT / "samples" / sample["file"]).read_bytes(), new_record(sample["file"]),
                              [], lambda r: None, today=date.today())
        decision, meta = record["decision"], record["meta"]
        used_ai = (meta.get("engine") or "").startswith("AI")
        good = decision["status"] == sample["expected"] and used_ai
        failures += not good
        print(f"{'PASS' if good else 'FAIL'}  {sample['file']:36} expected {sample['expected']:8} got {decision['status']}")
        if not good:
            print(f"      reader: {meta.get('engine')} {meta.get('fallback_reason') or ''}")
            print(f"      why:    {decision['headline']}")
            print(f"      read:   {json.dumps(record['extraction'])}")
    print(f"\n{'All samples correct with the real AI reader.' if not failures else f'{failures} sample(s) need attention.'}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
