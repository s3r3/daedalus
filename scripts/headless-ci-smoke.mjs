#!/usr/bin/env node
/**
 * Fase 3.5 external-CI smoke: run the BUILT `daedalus -p` binary against a
 * local OpenAI-compatible stub provider (no secrets, no network beyond
 * 127.0.0.1) and assert the headless JSON schema v1 contract + exit codes:
 *
 *   1. success  -> one JSON line, schema_version 1, outcome success,
 *                  exit_code 0, process exit 0, file actually written
 *   2. provider -> HTTP 500: harness max_errors stop, outcome stopped,
 *                  exit_code 3, process exit 3 (never a false success)
 *   3. failure  -> unknown --skill throws: outcome failed, exit_code 1,
 *                  process exit 1, still one JSON line
 *   4. usage    -> invalid --output-format: nothing on stdout, exit 2;
 *                  invalid --mode in JSON mode: one JSON line, exit 2
 *
 * Run by the `headless-ci` job in .github/workflows/ci.yml after
 * `npm run build --workspace=core --workspace=cli`. Also runnable locally:
 *   node scripts/headless-ci-smoke.mjs
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const cliEntry = join(repoRoot, "cli", "dist", "index.js");
if (!existsSync(cliEntry)) {
  console.error(`FAIL built CLI not found at ${cliEntry} — build core+cli first`);
  process.exit(1);
}

let failures = 0;
function check(label, condition, detail = "") {
  if (condition) {
    console.log(`PASS ${label}`);
  } else {
    failures++;
    console.log(`FAIL ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

/** Deterministic stub: 1st call = write_file tool call, later = done text. */
function stubProvider(mode) {
  let calls = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      calls++;
      if (mode === "fail") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stub provider failure (headless-ci-smoke)" } }));
        return;
      }
      const message = calls === 1
        ? {
            role: "assistant",
            content: "",
            tool_calls: [{
              id: "call_1",
              type: "function",
              function: { name: "write_file", arguments: JSON.stringify({ path: "result.txt", content: "halo dari stub CI" }) },
            }],
          }
        : { role: "assistant", content: "done: file written — halo dari stub CI" };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-stub",
        object: "chat.completion",
        model: "stub-model",
        choices: [{ index: 0, message, finish_reason: calls === 1 ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
    });
  });
}

function runCli(args, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`daedalus timed out after 120s; stdout=${stdout.slice(-500)} stderr=${stderr.slice(-500)}`));
    }, 120_000);
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

function parseSingleJson(label, stdout) {
  const lines = stdout.trim().split("\n").filter(Boolean);
  check(`${label}: stdout is exactly one line`, lines.length === 1, `got ${lines.length} lines: ${stdout.slice(0, 300)}`);
  try {
    return JSON.parse(lines[0] ?? "");
  } catch {
    check(`${label}: stdout line parses as JSON`, false, stdout.slice(0, 300));
    return {};
  }
}

const workspace = mkdtempSync(join(tmpdir(), "daedalus-headless-ci-"));
writeFileSync(join(workspace, "halo.txt"), "halo");
const servers = [];

try {
  // 1) Success path against the stub provider.
  const ok = await stubProvider("ok");
  servers.push(ok.server);
  const okEnv = {
    LLM_BASE_URL: ok.baseUrl,
    LLM_MODEL: "stub-model",
    LLM_API_KEY: "stub-key-not-a-secret",
    DAEDALUS_HOME: join(workspace, ".daedalus-home"),
  };
  const success = await runCli(
    ["-p", "buat result.txt berisi halo\ndone: file written", "--output-format", "json", "--mode", "auto", "--yolo", "--cwd", workspace],
    okEnv,
    workspace,
  );
  const parsed = parseSingleJson("success", success.stdout);
  check("success: process exit code 0", success.code === 0, `exit=${success.code} stderr=${success.stderr.slice(-300)}`);
  check("success: schema_version === 1", parsed.schema_version === 1, JSON.stringify(parsed).slice(0, 300));
  check("success: type === result", parsed.type === "result");
  check("success: outcome === success", parsed.outcome === "success", `outcome=${parsed.outcome}`);
  check("success: exit_code === 0", parsed.exit_code === 0);
  check("success: result is non-empty text", typeof parsed.result === "string" && parsed.result.length > 0, JSON.stringify(parsed.result));
  check("success: task_id present", typeof parsed.task_id === "string" && parsed.task_id.length > 0);
  check("success: report.task_id matches task_id", parsed.report?.task_id === parsed.task_id);
  check("success: report.cost.status present", typeof parsed.report?.cost?.status === "string");
  check(
    "success: result.txt actually written by the run",
    existsSync(join(workspace, "result.txt")) && readFileSync(join(workspace, "result.txt"), "utf8").includes("halo dari stub CI"),
  );

  // 2) Failure path: provider returns HTTP 500.
  const bad = await stubProvider("fail");
  servers.push(bad.server);
  const failure = await runCli(
    ["-p", "buat result.txt berisi halo", "--output-format", "json", "--mode", "auto", "--yolo", "--cwd", workspace],
    { ...okEnv, LLM_BASE_URL: bad.baseUrl, DAEDALUS_HOME: join(workspace, ".daedalus-home-fail") },
    workspace,
  );
  const failedParsed = parseSingleJson("provider-failure", failure.stdout);
  // Provider failure exhausts the harness error budget (max_errors), which
  // core classifies as a stop, not a plain failure — exit 3, documented in
  // docs/headless.md. The CI contract that matters: never exit 0, and the
  // JSON says so.
  check("provider-failure: process exit code 3 (stopped)", failure.code === 3, `exit=${failure.code} stdout=${failure.stdout.slice(0, 300)} stderr=${failure.stderr.slice(-300)}`);
  check("provider-failure: schema_version === 1", failedParsed.schema_version === 1);
  check("provider-failure: type === result", failedParsed.type === "result");
  check("provider-failure: outcome === stopped", failedParsed.outcome === "stopped", `outcome=${failedParsed.outcome}`);
  check("provider-failure: exit_code === 3", failedParsed.exit_code === 3);
  check("provider-failure: result explains the model failure", /gagal|failed/i.test(String(failedParsed.result ?? "")), String(failedParsed.result).slice(0, 200));

  // 3) Thrown failure: unknown skill fails the run before any model call.
  const thrown = await runCli(
    ["-p", "goal", "--output-format", "json", "--skill", "skill-tidak-ada-xyz", "--cwd", workspace],
    okEnv,
    workspace,
  );
  const thrownParsed = parseSingleJson("thrown-failure", thrown.stdout);
  check("thrown-failure: process exit code 1", thrown.code === 1, `exit=${thrown.code} stdout=${thrown.stdout.slice(0, 300)}`);
  check("thrown-failure: schema_version === 1", thrownParsed.schema_version === 1);
  check("thrown-failure: outcome === failed", thrownParsed.outcome === "failed", `outcome=${thrownParsed.outcome}`);
  check("thrown-failure: exit_code === 1", thrownParsed.exit_code === 1);
  check("thrown-failure: error names the skill", String(thrownParsed.error ?? "").includes("skill-tidak-ada-xyz"), String(thrownParsed.error).slice(0, 200));

  // 4) Usage errors.
  const usage = await runCli(["-p", "goal", "--output-format", "yaml"], okEnv, workspace);
  check("usage: process exit code 2", usage.code === 2, `exit=${usage.code}`);
  check("usage: stdout empty", usage.stdout === "", JSON.stringify(usage.stdout.slice(0, 200)));
  check("usage: stderr names --output-format", usage.stderr.includes("--output-format"), usage.stderr.slice(0, 200));

  const usageMode = await runCli(["-p", "goal", "--output-format", "json", "--mode", "bogus"], okEnv, workspace);
  const usageModeParsed = parseSingleJson("usage-mode", usageMode.stdout);
  check("usage-mode: process exit code 2", usageMode.code === 2, `exit=${usageMode.code} stdout=${usageMode.stdout.slice(0, 200)}`);
  check("usage-mode: schema_version === 1", usageModeParsed.schema_version === 1);
  check("usage-mode: outcome === failed", usageModeParsed.outcome === "failed");
  check("usage-mode: exit_code === 2", usageModeParsed.exit_code === 2);
  check("usage-mode: error names --mode", String(usageModeParsed.error ?? "").includes("--mode"), String(usageModeParsed.error).slice(0, 200));
} finally {
  for (const server of servers) await new Promise((resolve) => server.close(resolve));
  rmSync(workspace, { recursive: true, force: true });
}

if (failures > 0) {
  console.log(`headless-ci-smoke: ${failures} assertion(s) FAILED`);
  process.exit(1);
}
console.log("headless-ci-smoke: ALL ASSERTIONS PASSED");
