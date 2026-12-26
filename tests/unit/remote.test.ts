import { describe, expect, it } from "vitest";
import { assessWorkers, keptAwake, serveState, type WorkerInfo } from "../../apps/cli/src/remote.ts";

const DNS = "my-mac.example.ts.net.";
const web = (proxy: string, address = "my-mac.example.ts.net:443") => ({ Web: { [address]: { Handlers: { "/": { Proxy: proxy } } } } });

describe("remote: Tailscale address", () => {
  it("recognises the address that leads to the studio", () => {
    expect(serveState(web("http://127.0.0.1:4317"), DNS, 4317)).toEqual({ kind: "ready", url: "https://my-mac.example.ts.net" });
    expect(serveState(web("https+insecure://localhost:4317"), DNS, 4317).kind).toBe("ready");
    expect(serveState({}, DNS, 4317).kind).toBe("missing");
  });
  it("does not take over an address used by something else", () => {
    expect(serveState(web("http://127.0.0.1:43170"), DNS, 4317)).toEqual({ kind: "taken", target: "http://127.0.0.1:43170" });
  });
  it("never reports a public (funnel) address as ready", () => {
    expect(serveState({ ...web("http://127.0.0.1:4317"), AllowFunnel: { "my-mac.example.ts.net:443": true } }, DNS, 4317).kind).toBe("funnel");
    const other = "my-mac.example.ts.net:8443";
    expect(serveState({ ...web("http://127.0.0.1:4317", other), AllowFunnel: { [other]: true } }, DNS, 4317).kind).toBe("funnel");
  });
});

describe("remote: readiness", () => {
  const worker: WorkerInfo = { status: "online", capabilities: ["playwright"], providers: [{ id: "codex", available: true }], resources: { diskFreeGB: 80, onBattery: false } };
  it("passes a healthy worker", () => {
    expect(assessWorkers([worker])).toEqual({ problems: [], warnings: [], providers: ["codex"] });
  });
  it("reports what stops the work and what only limits it", () => {
    expect(assessWorkers([{ ...worker, status: "offline" }]).problems).toEqual(["no worker is online"]);
    const r = assessWorkers([{ status: "online", capabilities: [], providers: [{ id: "codex", available: false }], resources: { diskFreeGB: 1, onBattery: true } }]);
    expect(r.problems).toHaveLength(2);
    expect(r.warnings).toHaveLength(2);
  });
  it("finds the caffeinate that watches the studio", () => {
    expect(keptAwake("Details: caffeinate asserting on behalf of '/x/node' (pid 123)", 123)).toBe(true);
    expect(keptAwake("Details: caffeinate asserting on behalf of Process ID 123", 123)).toBe(true);
    expect(keptAwake("Details: caffeinate asserting on behalf of Process ID 1234", 123)).toBe(false);
  });
});
