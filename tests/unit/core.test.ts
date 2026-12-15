import { describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backoffMs, extractJsonObject, failureFingerprint, normalizeCapabilities, normalizeCapability, packContext, redact, PlanOutput, slugify, WORKER_CAPABILITIES } from "@aicrew/shared";
import { classifyProviderError, PROVIDER_LEVEL_FAILURES, runWithFreshSessionFallback, type AgentExecutionRequest, type AgentExecutionResult, type AgentStreamEvent } from "@aicrew/provider-sdk";
import { ClaudeCodeProvider } from "@aicrew/providers";
import { evaluateGates, routeProvider, withinSchedule, type RouteInput } from "@aicrew/orchestrator";
import { Store } from "@aicrew/persistence";
import { deliveredCommit } from "@aicrew/agent-runtime";

describe("failure fingerprinting", () => {
  it("ignores volatile details (paths, numbers, durations, timestamps)", () => {
    const a = "2026-01-01T10:00:00Z Error: expected 3 got 4 at /tmp/a/b.ts:10:5 (12ms)";
    const b = "2026-02-03T11:22:33Z Error: expected 7 got 9 at /var/x/y.ts:99:1 (845ms)";
    expect(failureFingerprint("implementation_bug", a)).toBe(failureFingerprint("implementation_bug", b));
  });
  it("distinguishes different failures and classes", () => {
    expect(failureFingerprint("x", "Error: cannot find module foo")).not.toBe(failureFingerprint("x", "TypeError: undefined is not a function"));
    expect(failureFingerprint("a", "Error: x")).not.toBe(failureFingerprint("b", "Error: x"));
  });
});

describe("context packing", () => {
  it("keeps caller order and truncates low-priority sections first", () => {
    const out = packContext(
      [
        { title: "Task", content: "T".repeat(1000), priority: 0 },
        { title: "Files", content: "F".repeat(5000), priority: 5 },
        { title: "Memory", content: "M".repeat(1000), priority: 1 },
      ],
      3000,
    );
    expect(out.indexOf("## Task")).toBeLessThan(out.indexOf("## Memory"));
    expect(out).toContain("T".repeat(1000));
    expect(out).toContain("M".repeat(1000));
    expect(out.length).toBeLessThan(3200);
  });
  it("never drops mandatory sections entirely", () => {
    const out = packContext([{ title: "Task", content: "x".repeat(10_000), priority: 0 }], 100);
    expect(out.length).toBeGreaterThan(1900);
    expect(out).toMatch(/characters omitted/);
  });
});

describe("misc utilities", () => {
  it("backoff grows and is capped", () => {
    expect(backoffMs(1, 10, 2, 60)).toBeLessThanOrEqual(backoffMs(5, 10, 2, 60) + 10_000);
    expect(backoffMs(20, 10, 2, 60)).toBeLessThanOrEqual(60_000 * 1.25);
  });
  it("extracts JSON objects from noisy agent text", () => {
    expect(extractJsonObject('Sure! ```json\n{"a":1,"b":{"c":2}}\n``` done')).toEqual({ a: 1, b: { c: 2 } });
    expect(extractJsonObject("no json here")).toBeNull();
  });
  it("slugifies", () => {
    expect(slugify("Žluťoučký kůň – Projekt!")).toBe("zlutoucky-kun-projekt");
  });
  it("redacts common credential formats", () => {
    const t = redact('AWS AKIAABCDEFGHIJKLMNOP password="hunter2hunter2" -----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----');
    expect(t).not.toContain("AKIAABCDEFGHIJKLMNOP");
    expect(t).not.toContain("hunter2hunter2");
    expect(t).not.toContain("\nabc\n");
  });
  it("agent output schemas are strict", () => {
    expect(PlanOutput.safeParse({ summary: "s", tasks: [], unexpected: true }).success).toBe(false);
  });
});

describe("provider error classification", () => {
  it.each([
    ["Claude usage limit reached|1999999999", "rate_limited"],
    ["Error: 429 Too Many Requests", "rate_limited"],
    ["You've hit your usage limit. Try again in 2 hours", "rate_limited"],
    ["Not logged in · Please run /login", "missing_credentials"],
    ["getaddrinfo ENOTFOUND api.anthropic.com", "infrastructure_failure"],
    ["something strange happened", "provider_failure"],
  ])("%s → %s", (text, cls) => {
    expect(classifyProviderError(text, 1).failureClass).toBe(cls);
  });
  it("parses retry-after hints", () => {
    expect(classifyProviderError("rate limit, try again in 2 hours", 1).retryAfterMs).toBe(7_200_000);
  });
  it("session_not_found is never a provider-level failure (no cooldown)", () => {
    expect(PROVIDER_LEVEL_FAILURES.has("session_not_found")).toBe(false);
  });
  it("provider-level failures do not count as attempts but code bugs do", () => {
    expect(PROVIDER_LEVEL_FAILURES.has("rate_limited")).toBe(true);
    expect(PROVIDER_LEVEL_FAILURES.has("implementation_bug")).toBe(false);
  });
});

describe("provider routing", () => {
  const ps = (id: string, extra: Record<string, unknown> = {}) => ({ id, available: true, authMethod: "subscription", ...extra });
  const base = (over: Partial<RouteInput> = {}): RouteInput =>
    ({
      task: { type: "implement", complexity: "medium", preferredProvider: null },
      role: { id: "backend-engineer", complexity: "medium", preferredProviders: ["claude-code", "codex"] },
      mode: "code",
      worker: { id: "w1", providers: [ps("claude-code"), ps("codex"), ps("ollama")] },
      preferences: [],
      disabled: [],
      modelOverrides: {},
      cooldowns: [],
      stats: [],
      now: 1000,
      ...over,
    }) as unknown as RouteInput;

  it("follows role preference and never sends code edits to local chat models", () => {
    expect(routeProvider(base())?.provider).toBe("claude-code");
    const onlyOllama = base({ worker: { id: "w1", providers: [ps("ollama")] } as never });
    expect(routeProvider(onlyOllama)).toBeNull();
  });
  it("skips providers in cooldown and disabled providers", () => {
    expect(routeProvider(base({ cooldowns: [{ workerId: "w1", providerId: "claude-code", cooldownUntil: 5000 }] }))?.provider).toBe("codex");
    expect(routeProvider(base({ disabled: ["claude-code"] }))?.provider).toBe("codex");
  });
  it("prefers an independent provider for reviews", () => {
    expect(routeProvider(base({ mode: "structured", avoidProvider: "claude-code" }))?.provider).toBe("codex");
  });
  it("learns from history", () => {
    const stats = [
      { provider: "claude-code", taskType: "implement", total: 10, succeeded: 1, avgMs: 1000 },
      { provider: "codex", taskType: "implement", total: 10, succeeded: 10, avgMs: 1000 },
    ];
    expect(routeProvider(base({ stats }))?.provider).toBe("codex");
  });
});

describe("quality gates", () => {
  const policy = { gui: "web" as const, hasE2eTooling: true, optional: ["integration_tests", "performance", "lint"] as never };
  const finding = (o: Record<string, unknown>) => ({ blocking: true, status: "open", severity: "major", title: "f", ...o }) as never;

  it("not_executed is never success for required gates", () => {
    const ev = evaluateGates({
      workerGates: [
        { gate: "build", status: "passed", summary: "" },
        { gate: "unit_tests", status: "not_executed", summary: "no tests" },
      ],
      reviewFindings: [],
      securityFindings: [],
      visualFindings: [],
      previous: [],
      policy,
    });
    expect(ev.passed).toBe(false);
    expect(ev.repairable.map((r) => r.gate)).toContain("unit_tests");
    expect(ev.repairable.map((r) => r.gate)).toContain("e2e_tests"); // web app without e2e
  });
  it("open blocking review findings fail code_review; blocked tooling is not sent to repair", () => {
    const ev = evaluateGates({
      workerGates: [{ gate: "visual", status: "blocked", summary: "no browser" }],
      reviewFindings: [finding({})],
      securityFindings: [],
      visualFindings: null,
      previous: [],
      policy: { ...policy, gui: "none" },
    });
    expect(ev.results.find((r) => r.gate === "code_review")?.status).toBe("failed");
    expect(ev.environmentBlocked.map((r) => r.gate)).toContain("visual");
    expect(ev.repairable.map((r) => r.gate)).not.toContain("visual");
  });
  it("detects regressions against earlier cycles", () => {
    const ev = evaluateGates({
      workerGates: [{ gate: "unit_tests", status: "failed", summary: "1 failed" }],
      reviewFindings: [],
      securityFindings: [],
      visualFindings: [],
      previous: [{ gate: "unit_tests", status: "passed" }] as never,
      policy: { ...policy, gui: "none" },
    });
    expect(ev.results.find((r) => r.gate === "regression")?.status).toBe("failed");
  });
  it("critical security findings fail the security gate", () => {
    const ev = evaluateGates({ workerGates: [], reviewFindings: [], securityFindings: [finding({ severity: "critical", blocking: false })], visualFindings: [], previous: [], policy });
    expect(ev.results.find((r) => r.gate === "security")?.status).toBe("failed");
  });
});

describe("worker schedule", () => {
  const w = (schedule: unknown) => ({ schedule }) as never;
  it("handles day windows and overnight windows", () => {
    const mon10 = new Date(2026, 0, 5, 10, 0); // Monday
    const mon23 = new Date(2026, 0, 5, 23, 0);
    expect(withinSchedule(w([]), mon10)).toBe(true);
    expect(withinSchedule(w([{ days: [1], from: "09:00", to: "17:00" }]), mon10)).toBe(true);
    expect(withinSchedule(w([{ days: [1], from: "09:00", to: "17:00" }]), mon23)).toBe(false);
    expect(withinSchedule(w([{ days: [1], from: "22:00", to: "06:00" }]), mon23)).toBe(true);
  });
});

describe("persistence", () => {
  it("migrates a fresh database idempotently", () => {
    const dir = mkdtempSync(join(tmpdir(), "aicrew-db-"));
    try {
      const s1 = new Store(join(dir, "s.db"));
      s1.close?.();
      const s2 = new Store(join(dir, "s.db"));
      expect(s2.listProjects()).toEqual([]);
      s2.close?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("workflow profiles", () => {
  it("loads profiles from workflows/ and they parse as project settings", async () => {
    const { loadWorkflows } = await import("@aicrew/skills-engine");
    const { ProjectSettings } = await import("@aicrew/shared");
    const { workflows, errors } = loadWorkflows(join(import.meta.dirname, "../../workflows"));
    expect(errors).toEqual([]);
    expect([...workflows.keys()].sort()).toEqual(["game", "prototype", "standard", "thorough"]);
    for (const w of workflows.values()) expect(ProjectSettings.safeParse(w.settings).success, w.id).toBe(true);
    expect(workflows.get("game")?.settings.maxParallelTasks).toBe(1);
  });
});

describe("sandbox profiles", () => {
  it("Seatbelt: network denial allows loopback only (regression: no local-ip catch-all)", async () => {
    const { seatbeltProfile } = await import("@aicrew/security");
    const p = seatbeltProfile({ writablePaths: [tmpdir()], allowNetwork: false });
    expect(p).toContain("(deny network*)");
    expect(p).not.toMatch(/\(allow network\*[^)]*\(local ip/);
    expect(p).toContain('(allow network-outbound (remote ip "localhost:*"))');
    expect(seatbeltProfile({ writablePaths: [tmpdir()], allowNetwork: true })).not.toContain("(deny network*)");
  });
  it("bubblewrap: hides credential stores, re-binds the workspace afterwards, unshares network", async () => {
    const { bwrapArgs, sensitivePaths } = await import("@aicrew/security");
    const ws = mkdtempSync(join(tmpdir(), "bw-"));
    try {
      const args = bwrapArgs({ writablePaths: [ws], allowNetwork: false });
      expect(args.slice(0, 3)).toEqual(["--ro-bind", "/", "/"]);
      expect(args).toContain("--unshare-net");
      const wsIdx = args.findIndex((a, i) => a === "--bind" && args[i + 1] === ws);
      expect(wsIdx).toBeGreaterThan(0);
      const hidden = sensitivePaths().filter((p) => args.includes(p));
      for (const h of hidden) expect(args.indexOf(h)).toBeLessThan(wsIdx);
      expect(bwrapArgs({ writablePaths: [ws], allowNetwork: true })).not.toContain("--unshare-net");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("security gate evidence", () => {
  it("is blocked (not passed) when the security review did not run (M3)", () => {
    const ev = evaluateGates({ workerGates: [], reviewFindings: [], securityFindings: [], visualFindings: [], previous: [], policy: { gui: "none", hasE2eTooling: false, optional: [] }, securityReviewed: false });
    expect(ev.results.find((r) => r.gate === "security")?.status).toBe("blocked");
    expect(ev.passed).toBe(false);
  });
});

describe("read-deny list for nested workspaces", () => {
  it("denies siblings along the way instead of the folder that contains the workspace", async () => {
    const { denyReadPaths } = await import("@aicrew/security");
    const home = mkdtempSync(join(tmpdir(), "studio-home-"));
    const prev = process.env.STUDIO_HOME;
    process.env.STUDIO_HOME = home;
    try {
      const { mkdirSync, writeFileSync, realpathSync } = await import("node:fs");
      mkdirSync(join(home, "workspaces", "p1", "task-a"), { recursive: true });
      mkdirSync(join(home, "workspaces", "p2"), { recursive: true });
      writeFileSync(join(home, "config.json"), "{}");
      const r = realpathSync(home);
      const deny = denyReadPaths([join(home, "workspaces", "p1", "task-a")]);
      expect(deny).toContain(join(r, "config.json"));
      expect(deny).toContain(join(r, "workspaces", "p2"));
      expect(deny).not.toContain(r);
      expect(deny.some((d) => join(r, "workspaces", "p1", "task-a").startsWith(d))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.STUDIO_HOME;
      else process.env.STUDIO_HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("read-deny list has no silent caps", () => {
  it("denies every sibling of a large protected folder (regression: 400-entry cap)", async () => {
    const { denyReadPaths } = await import("@aicrew/security");
    const { mkdirSync, writeFileSync, realpathSync } = await import("node:fs");
    const home = mkdtempSync(join(tmpdir(), "studio-home-"));
    const prev = process.env.STUDIO_HOME;
    process.env.STUDIO_HOME = home;
    try {
      mkdirSync(join(home, "workspaces", "p", "ws"), { recursive: true });
      for (let i = 0; i < 450; i++) writeFileSync(join(home, `f${String(i).padStart(3, "0")}`), "x");
      writeFileSync(join(home, "zz-secret.txt"), "x");
      const r = realpathSync(home);
      const deny = denyReadPaths([join(home, "workspaces", "p", "ws")]);
      expect(deny).toContain(join(r, "f449"));
      expect(deny).toContain(join(r, "zz-secret.txt"));
    } finally {
      if (prev === undefined) delete process.env.STUDIO_HOME;
      else process.env.STUDIO_HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("planning prompt task limit", () => {
  it("states maxTasks for every plan and the replace semantics for a replan", async () => {
    const { ProjectSettings } = await import("@aicrew/shared");
    const { taskPrompt } = await import("@aicrew/orchestrator");
    type Inputs = Parameters<typeof taskPrompt>[0];
    const settings = ProjectSettings.parse({ autonomy: { maxTasks: 10 } });
    const project = { name: "p", repoOrigin: "new", adapter: null, assignment: "Build an app", settings } as unknown as Inputs["project"];
    const mk = (key: string, type: string, status: string, input: Record<string, unknown> = {}) =>
      ({ id: key, key, type, status, input, title: key, description: "", role: null, acceptanceCriteria: [], dependencies: [], blockedReason: null }) as unknown as Inputs["task"];
    const base = { project, docs: {}, criteria: [], previousFailures: [], references: [], lessons: [] };

    const initial = taskPrompt({ ...base, task: mk("plan", "planning", "RUNNING"), tasks: [] });
    expect(initial).toContain("at most 10 tasks");

    // A Replan before any plan completed is an initial plan: full limit and initial-plan wording.
    const firstReplan = taskPrompt({ ...base, task: mk("replan-1", "planning", "RUNNING", { replan: true }), tasks: [mk("planning", "planning", "CANCELLED")] });
    expect(firstReplan).toContain("at most 10 tasks");
    expect(firstReplan).toContain("produce the complete initial plan");

    const plan = mk("planning", "planning", "COMPLETED");
    const existing = [plan, mk("a", "implement", "COMPLETED"), mk("b", "implement", "READY"), mk("c", "docs", "QUEUED"), mk("d", "implement", "BLOCKED"), mk("e", "review", "READY")];
    const replan = taskPrompt({ ...base, task: mk("replan-1", "planning", "RUNNING", { replan: true }), tasks: existing });
    // A true replan replaces every unfinished task: full limit, replace semantics, cancelTaskKeys ignored.
    expect(replan).toContain("REPLAN RULES");
    expect(replan).toContain("is cancelled and replaced by the tasks of your plan");
    expect(replan).toContain("do not reuse their keys");
    expect(replan).toContain("cancelTaskKeys is ignored");
    expect(replan).toContain("at most 10 tasks");
    expect(replan).not.toContain("complete initial plan");
    expect(initial).not.toContain("REPLAN RULES");
    // Approved work being merged is listed as kept.
    const merging = taskPrompt({ ...base, task: mk("replan-1", "planning", "RUNNING", { replan: true }), tasks: [...existing, mk("feat", "implement", "TESTING")] });
    expect(merging).toContain("Kept (approved, being merged; treat as COMPLETED): feat.");
    expect(replan).not.toContain("Kept (approved");
  });
});

describe("capability normalisation", () => {
  it("keeps vocabulary tokens (case-insensitive) and maps common aliases", () => {
    for (const c of WORKER_CAPABILITIES) expect(normalizeCapability(c.toUpperCase())).toBe(c);
    const cases: Record<string, string> = {
      "unity-editor": "unity",
      "Unity Editor": "unity",
      unity6: "unity",
      "Unreal Engine 5": "unreal",
      ue5: "unreal",
      node: "nodejs",
      "Node.js 20": "nodejs",
      npm: "nodejs",
      ".NET 8 SDK": "dotnet",
      dotnet_sdk: "dotnet",
      android: "android-sdk",
      "Android SDK with platform-tools": "android-sdk",
      "iOS Simulator": "ios-simulator",
      "Xcode 16 with command line tools": "xcode",
      "python3.12": "python",
      macOS: "macos",
      "unity@6000.3.29f1": "unity",
      "unity-6000.3.29f1": "unity",
      "Unity\u200B Editor": "unity",
      "\uFF35nity": "unity", // fullwidth U, NFKC-normalised
      go: "go",
      golang: "go",
      linux: "linux",
      "Mac OS": "macos",
    };
    for (const [input, out] of Object.entries(cases)) expect(normalizeCapability(input), input).toBe(out);
  });

  it("maps prose that starts with a tool and drops everything else", () => {
    const { caps, dropped } = normalizeCapabilities([
      "Unity 6000.3.29f1 editor at /Applications/Unity/Hub/Editor/6000.3.29f1 with a valid licence, run in batch mode",
      "Network access to packages.unity.com",
      "shell",
      "bash",
      "network-download",
      "image-review",
      "documentation",
      "Requires macOS modules for the build",
      "constructor",
      "unity",
      "",
    ]);
    expect(caps).toEqual(["unity"]);
    expect(dropped).toEqual(["Network access to packages.unity.com", "shell", "bash", "network-download", "image-review", "documentation", "Requires macOS modules for the build", "constructor"]);
    expect(normalizeCapabilities(null)).toEqual({ caps: [], dropped: [] });
  });

  it("never derives alternatives, optional tools, operating systems or short words from prose", () => {
    for (const input of [
      "Linux or macOS",
      "macOS or Linux",
      "Windows (optional, for builds)",
      "Docker (optional)",
      "Docker if available",
      "Either Xcode or Android SDK",
      "Playwright (recommended)",
      "macOS/Linux",
      "iOS/Android simulator",
      "Go to the Unity hub",
      "Linux build machine",
      "macOS with Xcode installed",
      "Windows 11 host",
    ])
      expect(normalizeCapability(input), input).toBeNull();
    // Paths later in a sentence do not disqualify a clear tool requirement.
    expect(normalizeCapability("Unity 6000.3.29f1 editor at /Applications/Unity/Hub/Editor/6000.3.29f1")).toBe("unity");
  });

  it("drops conflicting operating systems (one worker cannot be both)", () => {
    expect(normalizeCapabilities(["linux", "macos", "unity"])).toEqual({ caps: ["unity"], dropped: ["linux", "macos"] });
    expect(normalizeCapabilities(["windows", "windows-build", "unity"]).caps).toEqual(["windows", "windows-build", "unity"]);
    expect(normalizeCapabilities(["macos", "xcode"]).caps).toEqual(["macos", "xcode"]);
  });
});

describe("engine projects: the studio runs the tooling", () => {
  it("tells code agents of engine projects not to start the editor and where to list studio-run checks", async () => {
    const { ProjectSettings } = await import("@aicrew/shared");
    const { taskPrompt } = await import("@aicrew/orchestrator");
    type Inputs = Parameters<typeof taskPrompt>[0];
    const settings = ProjectSettings.parse({});
    const project = (adapter: string) => ({ name: "p", repoOrigin: "new", adapter, assignment: "Build a game", settings }) as unknown as Inputs["project"];
    const task = (type: string) => ({ id: "t", key: "scaffold", type, status: "RUNNING", input: {}, title: "Scaffold", description: "", role: null, acceptanceCriteria: [], dependencies: [], blockedReason: null }) as unknown as Inputs["task"];
    const base = { docs: {}, criteria: [], previousFailures: [], references: [], lessons: [], tasks: [] };
    const unity = taskPrompt({ ...base, project: project("unity"), task: task("implement") });
    expect(unity).toContain("ENGINE TOOLING: the Unity editor cannot run inside your sandbox");
    expect(unity).toContain("Do NOT try to start it");
    expect(unity).toContain("`verificationPending`, NOT in `incomplete`");
    expect(taskPrompt({ ...base, project: project("unreal"), task: task("repair") })).toContain("Unreal Editor cannot run");
    const node = taskPrompt({ ...base, project: project("nodejs"), task: task("implement") });
    expect(node).not.toContain("ENGINE TOOLING");
    expect(node).toContain("`incomplete` lists only work you did NOT finish");
    // Reviewers are told not to start the editor or a built game, without the coding instructions; other tasks get no note.
    const review = taskPrompt({ ...base, project: project("unity"), task: task("review") });
    expect(review).toContain("built players/games cannot run inside your sandbox. Do NOT start them");
    expect(review).not.toContain("Write the code, tests and scripts");
    expect(taskPrompt({ ...base, project: project("nodejs"), task: task("review") })).not.toContain("ENGINE TOOLING");
    expect(taskPrompt({ ...base, project: project("unity"), task: task("architecture") })).not.toContain("ENGINE TOOLING");
  });

  it("a retry without new changes still delivers the commits earlier attempts left on the task branch", () => {
    expect(deliveredCommit("new", ["a.cs"], "head")).toBe("new");
    expect(deliveredCommit(null, ["a.cs"], "head")).toBe("head");
    expect(deliveredCommit(null, [], "head")).toBeNull();
  });
});

describe("Claude Code leftovers after the final answer", () => {
  // A fake `claude` that answers while a background command it started never ends.
  async function run(resultBeforeExit: boolean) {
    const dir = mkdtempSync(join(tmpdir(), "aicrew-linger-"));
    const bin = join(dir, "claude");
    const pidFile = join(dir, "child.pid");
    writeFileSync(
      bin,
      `#!${process.execPath}
const { spawn } = require("node:child_process");
const out = (o) => console.log(JSON.stringify(o));
const result = () => out({ type: "result", subtype: "success", is_error: false, session_id: "s", result: "ok", structured_output: { ok: true } });
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
out({ type: "assistant", message: { content: [{ type: "tool_use", name: "StructuredOutput", input: {} }] } });
if (${resultBeforeExit}) result();
child.on("exit", () => { if (!${resultBeforeExit}) result(); process.exit(0); });
`,
    );
    chmodSync(bin, 0o755);
    const events: AgentStreamEvent[] = [];
    try {
      const r = await new ClaudeCodeProvider({ binary: bin, lingerMs: 300 }).execute({
        executionId: "linger", cwd: dir, mode: "structured", systemPrompt: "s", prompt: "p", outputSchema: { type: "object" }, model: null,
        timeoutMs: 25_000, allowNetwork: false, resumeSessionId: null, onEvent: (e: AgentStreamEvent) => events.push(e),
      });
      return { r, events, childPid: Number(readFileSync(pidFile, "utf8")) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it.skipIf(process.platform === "win32")("a hung background process is stopped and the answer is kept, not held until the timeout", async () => {
    for (const resultBeforeExit of [false, true]) {
      const { r, events, childPid } = await run(resultBeforeExit);
      expect(r.status).toBe("succeeded");
      expect(r.output).toEqual({ ok: true });
      expect(alive(childPid)).toBe(false);
      expect(events.some((e) => e.stream === "system" && /background process/.test(e.text))).toBe(true);
    }
  }, 60_000);

  /** Runs a fake `claude` whose body can use out(), so(id), result(v), sleep(ms) and a background child `bg`. */
  async function script(body: string) {
    const dir = mkdtempSync(join(tmpdir(), "aicrew-linger-"));
    const bin = join(dir, "claude");
    writeFileSync(
      bin,
      `#!${process.execPath}
const { spawn } = require("node:child_process");
const out = (o) => console.log(JSON.stringify(o));
const use = (name, id) => out({ type: "assistant", message: { content: [{ type: "tool_use", name, id, input: {} }] } });
const text = (t) => out({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const result = (v) => out({ type: "result", subtype: "success", is_error: false, session_id: "s", result: "ok", structured_output: { v } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
require("node:fs").writeFileSync("cli.pid", String(process.pid));
(async () => { ${body} })();
`,
    );
    chmodSync(bin, 0o755);
    try {
      const r = await new ClaudeCodeProvider({ binary: bin, lingerMs: 200 }).execute({
        executionId: "linger", cwd: dir, mode: "structured", systemPrompt: "s", prompt: "p", outputSchema: { type: "object" }, model: null,
        timeoutMs: 20_000, allowNetwork: false, resumeSessionId: null,
      });
      return { r, cliPid: Number(readFileSync(join(dir, "cli.pid"), "utf8")) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.skipIf(process.platform === "win32")("a CLI that never exits after its result is stopped and its result is used", async () => {
    const { r, cliPid } = await script(`use("StructuredOutput", "a"); result("only"); setInterval(() => {}, 1000);`);
    expect(r.status).toBe("succeeded");
    expect(r.output).toEqual({ v: "only" });
    expect(alive(cliPid)).toBe(false);
  }, 30_000);

  it.skipIf(process.platform === "win32")("an agent that goes on after its answer is not interrupted and its latest answer counts", async () => {
    // Text only, for longer than every wait (200 ms + 5 x 200 ms).
    const texts = await script(`use("StructuredOutput", "a"); result("first"); for (let i = 0; i < 20; i++) { text("thinking " + i); await sleep(100); } use("StructuredOutput", "b"); result("second"); process.exit(0);`);
    expect(texts.r.output).toEqual({ v: "second" });
    // A newer answer whose result is late: the older result is never used instead.
    const late = await script(`use("StructuredOutput", "a"); result("first"); use("Bash", "t"); use("StructuredOutput", "b"); await sleep(2500); result("second"); process.exit(0);`);
    expect(late.r.output).toEqual({ v: "second" });
    // A rejected answer: the agent's background work is left alone while it tries again.
    const rejected = await script(`const bg = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" }); use("StructuredOutput", "a"); out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: true, content: "schema" }] } }); await sleep(1000); const kept = bg.exitCode === null && bg.signalCode === null; use("StructuredOutput", "b"); result(kept); process.exit(0);`);
    expect(rejected.r.output).toEqual({ v: true });
  }, 60_000);

  it.skipIf(process.platform === "win32")("progress reports of a hung background command do not prolong the wait", async () => {
    const { r } = await script(`const bg = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); setInterval(() => out({ type: "system", subtype: "task_progress" }), 50); bg.on("exit", () => process.exit(0)); use("StructuredOutput", "a"); result("x");`);
    expect(r.status).toBe("succeeded");
    expect(r.output).toEqual({ v: "x" });
  }, 30_000);

  it.skipIf(process.platform === "win32")("a CLI that failed after its result stays failed while a leftover holds its output open", async () => {
    const { r } = await script(`const env = { PATH: process.env.PATH }; spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { detached: true, env, stdio: ["ignore", "inherit", "ignore"] }).unref(); use("StructuredOutput", "a"); result("x"); await sleep(50); process.exit(1);`);
    expect(r.status).toBe("failed");
  }, 30_000);
});

describe("Claude Code resume fallback", () => {
  // A fake `claude` binary: refuses --resume like Claude Code does for an unknown session,
  // otherwise succeeds with structured output. Every argv is appended to calls.log.
  function fakeClaude(succeedFresh = true, mode: "cli" | "agent-text" = "cli") {
    const dir = mkdtempSync(join(tmpdir(), "aicrew-fake-claude-"));
    const bin = join(dir, "claude");
    writeFileSync(
      bin,
      `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, JSON.stringify(args) + "\\n");
const i = args.indexOf("--resume");
if (i >= 0 && ${JSON.stringify(mode)} === "agent-text") {
  // The agent worked (tool use) and its own text mentions the phrase: not a resume failure.
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "curl /api" } }] } }));
  console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "s", result: "No conversation found with session ID in the app's API response" }));
  process.exit(1);
}
if (i >= 0) {
  console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "new-id", result: "No conversation found with session ID: " + args[i + 1], usage: { input_tokens: 5, output_tokens: 1 } }));
  process.exit(1);
}
if (!${succeedFresh}) { console.log(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: "compile error in src/x.ts" })); process.exit(1); }
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "fresh-session" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "fresh-session", result: "ok", structured_output: { ok: true }, usage: { input_tokens: 100, output_tokens: 10 } }));
`,
    );
    chmodSync(bin, 0o755);
    return { dir, bin, calls: () => readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) };
  }
  const request = (cwd: string, events: AgentStreamEvent[]) => ({
    executionId: "e1",
    cwd,
    mode: "structured" as const,
    systemPrompt: "system",
    prompt: "full task prompt",
    outputSchema: { type: "object" },
    model: null,
    timeoutMs: 30_000,
    allowNetwork: false,
    resumeSessionId: "3f605e7a-dead",
    onEvent: (e: AgentStreamEvent) => events.push(e),
  });

  it("reruns once in a fresh session when the saved session is not found", async () => {
    const f = fakeClaude();
    try {
      const events: AgentStreamEvent[] = [];
      const r = await new ClaudeCodeProvider({ binary: f.bin }).execute(request(f.dir, events));
      expect(r.status).toBe("succeeded");
      expect(r.output).toEqual({ ok: true });
      expect(r.sessionId).toBe("fresh-session");
      const calls = f.calls();
      expect(calls).toHaveLength(2);
      expect(calls[0]).toContain("--resume");
      expect(calls[1]).not.toContain("--resume");
      expect(r.usage).toMatchObject({ inputTokens: 105, outputTokens: 11 }); // both runs counted
      expect(events.some((e) => e.stream === "system" && e.text.includes("resume failed") && e.text.includes("starting a fresh session"))).toBe(true);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("classifies a failing fresh run by its own error", async () => {
    const f = fakeClaude(false);
    try {
      const r = await new ClaudeCodeProvider({ binary: f.bin }).execute(request(f.dir, []));
      expect(r.status).toBe("failed");
      expect(r.error).toContain("compile error");
      expect(r.error).not.toMatch(/No conversation found/);
      expect(r.failureClass).not.toBe("session_not_found");
      expect(f.calls()).toHaveLength(2);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("does not rerun when the phrase comes after the agent already worked", async () => {
    const f = fakeClaude(true, "agent-text");
    try {
      const r = await new ClaudeCodeProvider({ binary: f.bin }).execute(request(f.dir, []));
      expect(r.status).toBe("failed");
      expect(r.failureClass).not.toBe("session_not_found");
      expect(f.calls()).toHaveLength(1);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });

  it("does not rerun without a resume request or when the time budget is spent", async () => {
    // The budget rule itself, deterministically (no real process or clock involved).
    const notFound = (durationMs: number): AgentExecutionResult => ({ status: "failed", output: null, text: "", sessionId: null, failureClass: "session_not_found", error: "No conversation found", retryAfterMs: null, usage: null, durationMs });
    const runs: Array<{ resume: string | null; timeoutMs: number }> = [];
    const stub = (durationMs: number) => async (r: AgentExecutionRequest) => {
      runs.push({ resume: r.resumeSessionId ?? null, timeoutMs: r.timeoutMs });
      return notFound(durationMs);
    };
    const base = request("/nonexistent", []) as AgentExecutionRequest;
    await runWithFreshSessionFallback({ ...base, timeoutMs: 30_000 }, stub(25_500)); // 4.5 s left: spent
    expect(runs).toHaveLength(1);
    await runWithFreshSessionFallback({ ...base, resumeSessionId: null, timeoutMs: 30_000 }, stub(100)); // no resume requested
    expect(runs).toHaveLength(2);
    await runWithFreshSessionFallback({ ...base, timeoutMs: 30_000 }, stub(20_000)); // 10 s left: one fresh run with that budget
    expect(runs.slice(2)).toEqual([{ resume: "3f605e7a-dead", timeoutMs: 30_000 }, { resume: null, timeoutMs: 10_000 }]);

    // And through the real provider: a total budget of 5 s can never leave 5 s for a rerun, while it
    // gives the fake CLI enough time to answer on a loaded machine (1 s made this test load-sensitive).
    const f = fakeClaude();
    try {
      const r = await new ClaudeCodeProvider({ binary: f.bin }).execute({ ...request(f.dir, []), timeoutMs: 5_000 });
      expect(r.failureClass).toBe("session_not_found"); // explicit class, no cooldown in the engine
      expect(f.calls()).toHaveLength(1);
    } finally {
      rmSync(f.dir, { recursive: true, force: true });
    }
  });
});
