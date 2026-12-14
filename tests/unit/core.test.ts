import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backoffMs, extractJsonObject, failureFingerprint, packContext, redact, PlanOutput, slugify } from "@aicrew/shared";
import { classifyProviderError, PROVIDER_LEVEL_FAILURES } from "@aicrew/provider-sdk";
import { evaluateGates, routeProvider, withinSchedule, type RouteInput } from "@aicrew/orchestrator";
import { Store } from "@aicrew/persistence";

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
  it("states maxTasks for an initial plan and the remaining capacity for a replan", async () => {
    const { ProjectSettings } = await import("@aicrew/shared");
    const { taskPrompt } = await import("@aicrew/orchestrator");
    type Inputs = Parameters<typeof taskPrompt>[0];
    const settings = ProjectSettings.parse({ autonomy: { maxTasks: 10 } });
    const project = { name: "p", repoOrigin: "new", adapter: null, assignment: "Build an app", settings } as unknown as Inputs["project"];
    const mk = (key: string, type: string, status: string, input: Record<string, unknown> = {}) =>
      ({ key, type, status, input, title: key, description: "", role: null, acceptanceCriteria: [], dependencies: [], blockedReason: null }) as unknown as Inputs["task"];
    const base = { project, docs: {}, criteria: [], previousFailures: [], references: [], lessons: [] };

    const initial = taskPrompt({ ...base, task: mk("plan", "planning", "RUNNING"), tasks: [] });
    expect(initial).toContain("at most 10 tasks");

    const existing = [mk("a", "implement", "COMPLETED"), mk("b", "implement", "READY"), mk("c", "docs", "QUEUED"), mk("d", "implement", "BLOCKED"), mk("e", "review", "READY")];
    const replan = taskPrompt({ ...base, task: mk("replan-1", "planning", "RUNNING", { replan: true }), tasks: existing });
    expect(replan).toContain("2 implementation/docs tasks are still open");
    expect(replan).toContain("at most 8 new tasks");

    const full = Array.from({ length: 10 }, (_, i) => mk(`t${i}`, "implement", "READY"));
    const none = taskPrompt({ ...base, task: mk("replan-2", "planning", "RUNNING", { replan: true }), tasks: full });
    expect(none).toContain("no new tasks may be added");
  });
});
