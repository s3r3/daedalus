#!/usr/bin/env python3
"""Single-shot LLM baseline for the 12-task evaluation suite.

This is a deliberately minimal *non-agentic* baseline: the model gets the task
goal and the current workspace files in one prompt, returns a JSON map of
changed files, and the runner writes them and executes the same validation
commands Daedalus uses. No tools, no multi-turn loop, no validation-driven
recovery. Used only for head-to-head comparison in the research report.

Usage:
  python3 evaluation/runners/run-baseline-singleshot.py \
      --model gcli/grok-4.7 \
      --output evaluation/reports/baseline-singleshot-grok-4.7-2026-12-31
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TASKS_PATH = ROOT / "evaluation" / "tasks" / "tasks.json"


def load_provider(provider_id: str = "9router") -> tuple[str, str]:
    path = Path(os.path.expanduser("~/.daedalus/providers.json"))
    data = json.loads(path.read_text())
    providers = data if isinstance(data, list) else data.get("providers", [])
    for p in providers:
        if p.get("id") == provider_id:
            return p["baseUrl"].rstrip("/"), p.get("apiKey", "")
    raise SystemExit(f"provider {provider_id!r} not found in {path}")


def build_prompt(task: dict) -> str:
    files = "\n\n".join(
        f"### FILE: {name}\n{content}" for name, content in task["setupFiles"].items()
    )
    criteria = "\n".join(f"- {c}" for c in task.get("doneCriteria", []))
    return (
        "You are fixing a small Node.js project. Do the task in ONE response.\n\n"
        f"Task: {task['goal']}\n"
        f"Done criteria:\n{criteria}\n\n"
        f"Current files:\n{files}\n\n"
        "Return ONLY a JSON object mapping relative file paths to their FULL new "
        "contents. Example: {\"src/file.js\": \"...\"}. Include only files you change."
    )


def call_model(base: str, key: str, model: str, prompt: str) -> tuple[str, float, dict]:
    body = json.dumps({
        "model": model,
        "temperature": 0,
        "seed": 42,
        "max_tokens": 4096,
        "messages": [
            {"role": "system", "content": "You are a careful software engineer. Reply with JSON only."},
            {"role": "user", "content": prompt},
        ],
    }).encode()
    req = urllib.request.Request(
        base + "/chat/completions",
        data=body,
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + key},
        method="POST",
    )
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=180) as resp:
        raw = resp.read().decode("utf-8", errors="replace")
    elapsed = (time.time() - t0) * 1000.0
    # Some 9router upstreams append an SSE-style "data: [DONE]" marker to the
    # JSON body; decode only the first complete JSON object.
    try:
        data, _ = json.JSONDecoder().raw_decode(raw.lstrip())
    except json.JSONDecodeError:
        data = json.loads(raw)
    content = data["choices"][0]["message"].get("content") or ""
    usage = data.get("usage", {})
    return content, elapsed, usage


def parse_files(text: str) -> dict[str, str] | None:
    text = text.strip()
    fence = re.search(r"```(?:json)?\s*(.*?)```", text, re.S)
    if fence:
        text = fence.group(1).strip()
    start, end = text.find("{"), text.rfind("}")
    if start == -1 or end == -1:
        return None
    try:
        obj = json.loads(text[start:end + 1])
    except Exception:
        return None
    if not isinstance(obj, dict):
        return None
    return {str(k): str(v) for k, v in obj.items() if isinstance(v, str)}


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
    ap.add_argument("--provider-id", default="9router")
    args = ap.parse_args()

    base, key = load_provider(args.provider_id)
    tasks = json.loads(TASKS_PATH.read_text())
    out = Path(args.output)
    if not out.is_absolute():
        out = ROOT / out
    (out / "runs").mkdir(parents=True, exist_ok=True)
    (out / "workspaces").mkdir(parents=True, exist_ok=True)

    results = []
    for task in tasks:
        ws = out / "workspaces" / task["id"]
        if ws.exists():
            import shutil
            shutil.rmtree(ws)
        ws.mkdir(parents=True)
        for rel, content in task["setupFiles"].items():
            p = ws / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(content)

        t0 = time.time()
        prompt = build_prompt(task)
        record = {
            "task_id": task["id"],
            "category": task["category"],
            "model": args.model,
            "mode": "single-shot-baseline",
        }
        try:
            content, call_ms, usage = call_model(base, key, args.model, prompt)
            files = parse_files(content)
            if files is None:
                record.update({
                    "outcome": "failed",
                    "failure_taxonomy": "parse_error",
                    "wall_clock_ms": int((time.time() - t0) * 1000),
                    "validation": [],
                    "checks_passed": 0,
                    "checks_failed": 0,
                    "usage": usage,
                    "raw_response": content[:2000],
                })
            else:
                for rel, text in files.items():
                    rel_path = Path(rel)
                    if rel_path.is_absolute() or ".." in rel_path.parts:
                        continue
                    p = ws / rel_path
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_text(text)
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
                    "usage": usage,
                    "files_changed": len(files),
                })
        except Exception as e:  # noqa: BLE001
            record.update({
                "outcome": "failed",
                "failure_taxonomy": "provider_error",
                "error": str(e)[:300],
                "wall_clock_ms": int((time.time() - t0) * 1000),
                "validation": [],
                "checks_passed": 0,
                "checks_failed": 0,
            })
        (out / "runs" / f"{task['id']}.json").write_text(json.dumps(record, indent=2))
        results.append(record)
        print(f"{task['id']}: {record['outcome']} ({record.get('failure_taxonomy')})", flush=True)

    total = len(results)
    success = sum(1 for r in results if r["outcome"] == "success")
    agg = {
        "mode": "single-shot-baseline",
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
        "mode": "single-shot-baseline",
        "provider_id": args.provider_id,
        "model": args.model,
        "temperature": 0,
        "seed": 42,
        "tasks": [t["id"] for t in tasks],
        "note": "Non-agentic baseline: one model call per task, no tools, no recovery loop.",
    }, indent=2))
    print(json.dumps(agg, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
