const TOKEN_KEY = "aicrew.adminToken";

/** Reads `#token=...` from the URL fragment once, persists it and strips it from the address bar. */
export function captureTokenFromUrl(): void {
  const hash = window.location.hash;
  if (!hash.includes("token=")) return;
  const params = new URLSearchParams(hash.slice(1));
  const token = params.get("token");
  if (token) localStorage.setItem(TOKEN_KEY, token);
  params.delete("token");
  const rest = params.toString();
  const url = window.location.pathname + window.location.search + (rest ? `#${rest}` : "");
  window.history.replaceState(null, "", url);
}

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
  authListeners.forEach((l) => l());
}

const authListeners = new Set<() => void>();
export function onAuthChange(l: () => void): () => void {
  authListeners.add(l);
  return () => authListeners.delete(l);
}

export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

async function request<T>(method: string, path: string, body?: unknown, opts: { raw?: boolean } = {}): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  if (res.status === 401) {
    setToken(null);
    throw new ApiError(401, "Authentication required", null);
  }
  if (!res.ok) {
    let payload: unknown = null;
    let message = `${res.status} ${res.statusText}`;
    try {
      payload = await res.json();
      const p = payload as { error?: string; issues?: Array<{ path: unknown[]; message: string }> };
      if (p?.error) message = p.error;
      if (p?.issues?.length) message += `: ${p.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`;
    } catch {
      /* not json */
    }
    throw new ApiError(res.status, message, payload);
  }
  if (opts.raw) return (await res.text()) as T;
  const ct = res.headers.get("content-type") ?? "";
  return (ct.includes("application/json") ? await res.json() : await res.text()) as T;
}

export const api = {
  get: <T>(path: string) => request<T>("GET", path),
  text: (path: string) => request<string>("GET", path, undefined, { raw: true }),
  post: <T>(path: string, body: unknown = {}) => request<T>("POST", path, body),
  patch: <T>(path: string, body: unknown) => request<T>("PATCH", path, body),
  put: <T>(path: string, body: unknown) => request<T>("PUT", path, body),
  del: <T>(path: string) => request<T>("DELETE", path),
};

/** Verifies a token without storing it. */
export async function checkToken(token: string): Promise<boolean> {
  const res = await fetch("/api/overview", { headers: { authorization: `Bearer ${token}` } });
  return res.ok;
}

export function artifactUrl(id: string): string {
  return `/api/artifacts/${encodeURIComponent(id)}?token=${encodeURIComponent(getToken() ?? "")}`;
}

export function wsUrl(): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws?token=${encodeURIComponent(getToken() ?? "")}`;
}

/** Loads an image that needs the bearer header (an <img> cannot send it). */
export async function fetchImage(path: string): Promise<Blob> {
  const res = await fetch(path, { headers: { authorization: `Bearer ${getToken() ?? ""}` } });
  if (!res.ok) throw new ApiError(res.status, `Image could not be loaded (${res.status})`, null);
  return res.blob();
}

/** Downloads a JSON/text endpoint (which needs the bearer header) as a file. */
export async function downloadAuthenticated(path: string, filename: string): Promise<void> {
  const res = await fetch(path, { headers: { authorization: `Bearer ${getToken() ?? ""}` } });
  if (!res.ok) throw new ApiError(res.status, `Download failed (${res.status})`, null);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
