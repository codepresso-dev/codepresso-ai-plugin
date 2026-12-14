import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { execFile, spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_SEARCH_PATTERN,
  OMP_CLI_COMMANDS,
  OMP_ENV,
  OMP_TOOLS,
  TARGET_ENV,
  buildOmpArgs,
  buildOmpVerifyPrompt,
  compileSearchPattern,
  parsePrRef,
  prWorkSubdir,
  quoteWindowsArg,
  resolveWorkFile,
} from "../scripts/lib/pr-review.mjs";

// Tools for the headless OMP PR reviewer (scripts/pr-review-cli.mjs `tick` with prReview.agent "omp").
// Loaded only through `--trusted-extension` by that run, never from package.json#omp.extensions.
// OMP has no per-command allow rule, so the run gets no shell and no built-in file tools: these
// tools are the whole surface, and a `tool_call` guard refuses anything else that slips in.

const WORK_ROOT = join(homedir(), ".codepresso", "pr-review");
// Only the target PR's dir: the whole root also holds other PRs' diffs (private repos the PR
// author may not see). Null when the run has no target; the extension then registers nothing.
const TARGET = parsePrRef(process.env[TARGET_ENV]);
const PR_DIR = TARGET ? join(WORK_ROOT, ...prWorkSubdir(TARGET.repo, TARGET.number).split("/")) : null;
const CLI_PATH = fileURLToPath(new URL("../scripts/pr-review-cli.mjs", import.meta.url));
const EXTENSION_PATH = fileURLToPath(import.meta.url);
const IS_WINDOWS = process.platform === "win32";
const MAX_OUTPUT = 100_000;
const MAX_READ_LINES = 2000;
const MAX_MATCHES = 200;
const CLI_TIMEOUT_MS = 5 * 60_000;
const VERIFY_TIMEOUT_MS = 8 * 60_000;

type Role = "reviewer" | "verifier";

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }], details: {} };
}

function clip(value: string): string {
  return value.length > MAX_OUTPUT ? `${value.slice(0, MAX_OUTPUT)}\n…(truncated at ${MAX_OUTPUT} chars)` : value;
}

/** Stop the verifier and what it started. On Windows a `.cmd` launch is cmd.exe → omp, and
 *  `child.kill()` would end only cmd.exe, leaving omp running outside tick's process tree. */
function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (IS_WINDOWS) execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {});
    else process.kill(pid, "SIGKILL");
  } catch { /* already gone */ }
}

function runCli(command: string, args: string[], signal?: AbortSignal): Promise<string> {
  const node = process.env[OMP_ENV.node] || "node";
  return new Promise((done, failed) => {
    // execFile without a shell: args reach the CLI as-is, nothing else can run.
    execFile(node, [CLI_PATH, command, ...args], {
      encoding: "utf-8",
      timeout: CLI_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
      signal,
    }, (err, stdout, stderr) => {
      if (err) failed(new Error(`pr-review-cli ${command} failed: ${String(stderr || err.message).trim()}`));
      else done(stdout);
    });
  });
}

/** A fresh `omp -p` with the verifier's read-only tools: the second pass sees only the brief.
 *  The brief file is removed afterwards so one file per verification does not pile up. */
async function runVerifier(root: string, brief: string, signal?: AbortSignal): Promise<string> {
  const promptFile = join(WORK_ROOT, "prompts", `verify-${process.pid}-${Date.now()}.md`);
  await mkdir(dirname(promptFile), { recursive: true });
  await writeFile(promptFile, buildOmpVerifyPrompt(brief, root));
  try {
    return await spawnVerifier(root, promptFile, signal);
  } finally {
    await rm(promptFile, { force: true }).catch(() => { /* a leftover file must not hide the verifier's result */ });
  }
}

function spawnVerifier(root: string, promptFile: string, signal?: AbortSignal): Promise<string> {
  const bin = process.env[OMP_ENV.omp] || "omp";
  const args = buildOmpArgs({
    promptFile,
    extensionPath: EXTENSION_PATH,
    role: "verifier",
    model: process.env[OMP_ENV.model] || null,
  });
  const env = { ...process.env, [OMP_ENV.role]: "verifier" };
  const viaCmd = IS_WINDOWS && /\.(cmd|bat)$/i.test(bin);
  return new Promise((done, failed) => {
    const opts = { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] as const };
    const child = viaCmd
      ? spawn([bin, ...args].map(quoteWindowsArg).join(" "), { ...opts, shell: true })
      : spawn(bin, args, opts);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf-8").on("data", (d: string) => { stdout += d; });
    child.stderr.setEncoding("utf-8").on("data", (d: string) => { stderr = (stderr + d).slice(-4000); });
    const stop = () => killTree(child.pid);
    const timer = setTimeout(stop, VERIFY_TIMEOUT_MS);
    signal?.addEventListener("abort", stop, { once: true });
    child.on("error", failed);
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (code === 0 && stdout.trim()) done(clip(stdout.trim()));
      else failed(new Error(`verifier exit=${code}: ${stderr.trim() || "(no output)"}`));
    });
  });
}

export default function prReviewTools(pi: ExtensionAPI): void {
  const role = process.env[OMP_ENV.role] as Role | undefined;
  if (role !== "reviewer" && role !== "verifier") return;
  if (!PR_DIR) return;
  const root = PR_DIR;
  pi.setLabel("codepresso PR review");
  const type = pi.arktype;
  const allowed = new Set<string>(OMP_TOOLS[role]);
  const commands: string[] = OMP_CLI_COMMANDS[role];

  // Defense in depth: `--tools` already limits the set, this refuses whatever else gets offered.
  pi.on("tool_call", async (event) => {
    if (allowed.has(event.toolName)) return undefined;
    return { block: true, reason: `${event.toolName} is not available in the PR review run` };
  });

  const cliParams = type({
    command: type.string.describe(`One of: ${commands.join(", ")}`),
    args: type.string.array().describe("Arguments, one item each, without shell quoting"),
  });
  pi.registerTool<typeof cliParams>({
    name: "pr_review_cli",
    label: "PR review CLI",
    description: `Run codepresso pr-review-cli.mjs <command> <args...>. Commands: ${commands.join(", ")}.`,
    parameters: cliParams,
    loadMode: "essential",
    approval: "exec",
    async execute(_id, params, signal) {
      if (!commands.includes(params.command)) throw new Error(`command must be one of: ${commands.join(", ")}`);
      return text(clip(await runCli(params.command, params.args, signal)));
    },
  });

  const readParams = type({
    path: type.string.describe(`File under ${root} (absolute, or relative to it)`),
    "offset?": type.number.describe("First line to return, 1-based (default 1)"),
    "limit?": type.number.describe(`Lines to return (default and max ${MAX_READ_LINES})`),
  });
  pi.registerTool<typeof readParams>({
    name: "pr_review_read",
    label: "Read work file",
    description: `Read a file from the PR review work dir (${root}) with line numbers. Use offset/limit for large diffs.`,
    parameters: readParams,
    loadMode: "essential",
    approval: "read",
    async execute(_id, params) {
      const lines = (await readFile(await resolveWorkFile(root, params.path), "utf-8")).split(/\r?\n/);
      const start = Math.max(1, Math.floor(params.offset ?? 1));
      const count = Math.min(MAX_READ_LINES, Math.max(1, Math.floor(params.limit ?? MAX_READ_LINES)));
      const slice = lines.slice(start - 1, start - 1 + count).map((l, i) => `${start + i}\t${l}`);
      const end = start - 1 + slice.length;
      const more = end < lines.length ? `\n…(lines ${start}-${end} of ${lines.length}; continue with offset ${end + 1})` : "";
      return text(clip(slice.join("\n")) + more);
    },
  });

  const searchParams = type({
    path: type.string.describe(`File under ${root}`),
    pattern: type.string.describe(`JavaScript regular expression (max ${MAX_SEARCH_PATTERN} characters)`),
    "ignoreCase?": type.boolean,
  });
  pi.registerTool<typeof searchParams>({
    name: "pr_review_search",
    label: "Search work file",
    description: `Find lines matching a regex in one file of the PR review work dir (max ${MAX_MATCHES} matches).`,
    parameters: searchParams,
    loadMode: "essential",
    approval: "read",
    async execute(_id, params) {
      const re = compileSearchPattern(params.pattern, params.ignoreCase);
      const lines = (await readFile(await resolveWorkFile(root, params.path), "utf-8")).split(/\r?\n/);
      const hits: string[] = [];
      for (let i = 0; i < lines.length && hits.length < MAX_MATCHES; i++) {
        if (re.test(lines[i])) hits.push(`${i + 1}\t${lines[i]}`);
      }
      return text(hits.length ? clip(hits.join("\n")) : "(no matches)");
    },
  });

  if (role !== "reviewer") return;

  const writeParams = type({
    path: type.string.describe("files.reviewBody from context.json (a review.md in the PR's work dir)"),
    content: type.string,
  });
  pi.registerTool<typeof writeParams>({
    name: "pr_review_write",
    label: "Write review body",
    description: "Write the review comment to files.reviewBody. Only a file named review.md in an existing work dir.",
    parameters: writeParams,
    loadMode: "essential",
    approval: "write",
    async execute(_id, params) {
      if (basename(params.path) !== "review.md") throw new Error("only review.md can be written");
      const dir = await resolveWorkFile(root, dirname(resolve(root, params.path)));
      const target = join(dir, "review.md");
      await writeFile(target, params.content, "utf-8");
      return text(`wrote ${target}`);
    },
  });

  const verifyParams = type({
    prompt: type.string.describe("The verifier brief: diff paths, the file command, headSha and repo, numbered findings, prDescription, authorReplies, otherComments and relatedItems"),
  });
  pi.registerTool<typeof verifyParams>({
    name: "pr_review_verify",
    label: "Verify findings",
    description: "Second pass: a fresh, read-only reviewer tries to disprove each finding and returns keep/downgrade/drop with evidence.",
    parameters: verifyParams,
    loadMode: "essential",
    approval: "exec",
    async execute(_id, params, signal) {
      return text(await runVerifier(root, params.prompt, signal));
    },
  });
}
