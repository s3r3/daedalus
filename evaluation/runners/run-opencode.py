#!/usr/bin/env python3
"""Head-to-head runner: OpenCode CLI on the same 12-task evaluation suite.

OpenCode is a separate open-source agent framework (opencode-ai/opencode /
anomalyco/opencode, v1.19.0 on this machine). It runs non-interactively via
`opencode run`, using the same 9router OpenAI-compatible provider and the same
model as the Daedalus live runs. Validation commands are identical to
evaluation/tasks/tasks.json.

Usage:
  python3 evaluation/runners/run-opencode.py \
      --model gcli/grok-4.7 \
      --output evaluation/reports/opencode-grok-4.7-2026-12-31
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TASKS_PATH = ROOT / "evaluation" / "tasks" / "tasks.json"
OPENCODE_SRC = Path(os.path.expanduser("~/.config/opencode/opencode.json"))


def build_config(model: str, dest: Path) -> Path:
    d = json.loads(OPENCODE_SRC.read_text())
    provider = d["provider"]
    models = provider["9router"].setdefault("models", {})
    models.setdefault(model, {"name": model})
    config = {
        "$schema": d.get("$schema"),
        "provider": provider,
        "model": f"9router/{model}",
    }
    dest.write_text(json.dumps(config, indent=2))
    return dest


def run_validations(workspace: Path, task: dict) -> list[dict]:
    results = []
    for vc in task["validationCommands"]:
        try:
            proc = subprocess.run(
                [vc["cmd"], *vc.get("args", [])],
                cwd=workspace,
                capture_output=True,
                text=True,
                timeout=30,
            )
            status = "pass" if proc.returncode == 0 else "fail"
            summary = (proc.stdout + proc.stderr).strip()[-300:] or "passed"
        except Exception as e:  # noqa: BLE001
            status, summary = "fail", str(e)[:300]
        results.append({
            "name": vc["name"],
            "cmd": " ".join([vc["cmd"], *vc.get("args", [])]),
            "status": status,
            "summary": summary,
        })
    return results


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--timeout", type=int, default=240)
    args = ap.parse_args()

    tasks = json.loads(TASKS_PATH.read_text())
    out = Path(args.output)
    if not out.is_absolute():
        out = ROOT / out
    (out / "runs").mkdir(parents=True, exist_ok=True)
    (out / "workspaces").mkdir(parents=True, exist_ok=True)
    config_path = build_config(args.model, out / "opencode-config.json")

    env = dict(os.environ)
    env["OPENCODE_CONFIG"] = str(config_path)

    results = []
    for task in tasks:
        ws = out / "workspaces" / task["id"]
        if ws.exists():
            shutil.rmtree(ws)
        ws.mkdir(parents=True)
        for rel, content in task["setupFiles"].items():
            p = ws / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(content)

        criteria = "\n".join(f"- {c}" for c in task.get("doneCriteria", []))
        prompt = (
            f"{task['goal']}\n\nDone criteria:\n{criteria}\n\n"
            "Work in the current directory and edit the files directly."
        )
        t0 = time.time()
        record = {
            "task_id": task["id"],
            "category": task["category"],
            "model": args.model,
            "framework": "opencode-1.19.0",
            "mode": "opencode-cli",
        }
        try:
            proc = subprocess.run(
                [
                    "opencode", "run",
                    "--dir", str(ws),
                    "--pure",
                    "--model", f"9router/{args.model}",
                    prompt,
                ],
                cwd=ws,
                env=env,
                capture_output=True,
                text=True,
                timeout=args.timeout,
            )
            validation = run_validations(ws, task)
            passed = sum(1 for v in validation if v["status"] == "pass")
            failed = len(validation) - passed
            record.update({
                "outcome": "success" if failed == 0 and validation else "failed",
                "failure_taxonomy": "none" if failed == 0 else "validation_failed",
                "wall_clock_ms": int((time.time() - t0) * 1000),
                "validation": validation,
                "checks_passed": passed,
                "checks_failed": failed,
                "exit_code": proc.returncode,
            })
            full_output = out / "runs" / f"{task['id']}.output.txt"
            full_output.write_text(proc.stdout + "\n" + proc.stderr)
        except subprocess.TimeoutExpired:
            record.update({
                "outcome": "failed",
                "failure_taxonomy": "timeout",
                "wall_clock_ms": int((time.time() - t0) * 1000),
                "validation": [],
                "checks_passed": 0,
                "checks_failed": 0,
            })
        except Exception as e:  # noqa: BLE001
            record.update({
                "outcome": "failed",
                "failure_taxonomy": "harness_error",
                "error": str(e)[:300],
                "wall_clock_ms": int((time.time() - t0) * 1000),
                "validation": [],
                "checks_passed": 0,
                "checks_failed": 0,
            })
        (out / "runs" / f"{task['id']}.json").write_text(json.dumps(record, indent=2))
        results.append(record)
        print(f"{task['id']}: {record['outcome']} ({record['failure_taxonomy']})", flush=True)

    total = len(results)
    success = sum(1 for r in results if r["outcome"] == "success")
    agg = {
        "mode": "opencode-cli",
        "framework": "opencode",
        "model": args.model,
        "total": total,
        "success": success,
        "failed": total - success,
        "success_rate": round(100.0 * success / total, 2) if total else 0.0,
        "avg_wall_clock_ms": round(sum(r["wall_clock_ms"] for r in results) / total, 2) if total else 0,
        "failure_taxonomy": {
            k: sum(1 for r in results if r.get("failure_taxonomy") == k)
            for k in sorted({r.get("failure_taxonomy") for r in results})
        },
    }
    (out / "aggregate.json").write_text(json.dumps(agg, indent=2))
    (out / "results.json").write_text(json.dumps(results, indent=2))
    (out / "manifest.json").write_text(json.dumps({
        "mode": "opencode-cli",
        "framework": "opencode",
        "provider_id": "9router",
        "model": args.model,
        "tasks": [t["id"] for t in tasks],
        "note": "Head-to-head run with an independent agent framework on the same 12 tasks and validations.",
    }, indent=2))
    print(json.dumps(agg, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
