/**
 * Secret redaction for logs, prompts and stored outputs.
 * Pattern based + exact-value based (values of secret-looking env variables).
 */
const PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{20,}/g,
  /sk-[A-Za-z0-9]{20,}/g,
  /sk-proj-[A-Za-z0-9_-]{20,}/g,
  /gh[pousr]_[A-Za-z0-9]{30,}/g,
  /github_pat_[A-Za-z0-9_]{30,}/g,
  /glpat-[A-Za-z0-9_-]{20,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /AIza[0-9A-Za-z_-]{35}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /(?<=(?:password|passwd|secret|token|api[_-]?key)\s*[=:]\s*["']?)[^\s"']{8,}/gi,
  /(?<=Bearer\s)[A-Za-z0-9._~+/=-]{16,}/g,
];

const SECRET_ENV = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE|CREDENTIAL|AUTH)/i;

let extraValues: string[] = [];

/** Registers concrete secret values (e.g. studio tokens) that must never appear in logs. */
export function registerSecretValues(values: Array<string | undefined | null>): void {
  for (const v of values) if (v && v.length >= 8 && !extraValues.includes(v)) extraValues.push(v);
}

export function secretEnvValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env)
    .filter(([k, v]) => SECRET_ENV.test(k) && typeof v === "string" && v.length >= 8)
    .map(([, v]) => v as string);
}

export function redact(text: string): string {
  if (!text) return text;
  let out = text;
  for (const v of extraValues) out = out.split(v).join("[REDACTED]");
  for (const p of PATTERNS) out = out.replace(p, "[REDACTED]");
  return out;
}

export function isSecretEnvName(name: string): boolean {
  return SECRET_ENV.test(name);
}
