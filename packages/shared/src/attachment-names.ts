/**
 * Names of text attachments of user inputs ("Add input"). Dependency-free and browser-safe: the
 * dashboard imports this file directly, so server validation and client sanitising cannot drift.
 */

/** Text formats accepted as input attachments (binary files are not supported). */
export const INPUT_ATTACHMENT_EXTENSIONS = [
  "md", "markdown", "txt", "text", "log", "json", "jsonc", "csv", "tsv", "yaml", "yml", "xml", "toml", "ini", "cfg", "conf",
  "html", "htm", "css", "scss", "svg", "js", "jsx", "mjs", "cjs", "ts", "tsx", "cs", "py", "java", "kt", "swift", "go", "rs",
  "rb", "php", "c", "h", "cpp", "hpp", "cc", "m", "sql", "sh", "gd", "shader", "hlsl", "glsl", "uss", "uxml", "lua", "dart", "vue", "svelte",
] as const;

export const INPUT_ATTACHMENT_NAME_MAX = 120;
/** Allowed name: starts with a letter or digit; letters, digits, spaces and . _ ( ) + - only. */
export const INPUT_ATTACHMENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ ()+-]{0,119}$/;
const DISALLOWED = /[^A-Za-z0-9._ ()+-]/g;

export function attachmentExtension(name: string): string {
  return name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
}

/** Why a name is not accepted (null = accepted). */
export function inputAttachmentNameProblem(name: string): string | null {
  if (!INPUT_ATTACHMENT_NAME_RE.test(name) || name.includes("..")) return `use letters, digits, spaces and . _ - ( ) + only (max ${INPUT_ATTACHMENT_NAME_MAX} characters, no folders, starting with a letter or digit)`;
  if (!(INPUT_ATTACHMENT_EXTENSIONS as readonly string[]).includes(attachmentExtension(name))) return `only text files are supported (${INPUT_ATTACHMENT_EXTENSIONS.join(", ")})`;
  return null;
}

/**
 * Turns a file name into an accepted one: folders dropped, diacritics transliterated (NFD, marks
 * stripped), other characters replaced by "-", no "..", no leading "." "_" or other punctuation,
 * at most 120 characters with the extension kept. The extension itself is not changed, so an
 * unsupported type is still reported by inputAttachmentNameProblem.
 */
export function sanitizeAttachmentName(raw: string): string {
  const clean = (x: string) =>
    x
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(DISALLOWED, "-")
      .replace(/\.{2,}/g, ".")
      .replace(/-{2,}/g, "-");
  const base = (raw.split(/[\\/]/).pop() ?? "").trim();
  const dot = base.lastIndexOf(".");
  // The extension is taken from the original name, so a name made only of other characters keeps its type.
  const ext = dot > 0 ? clean(base.slice(dot + 1)).replace(/[^A-Za-z0-9]/g, "").toLowerCase() : "";
  let stem = clean(dot > 0 ? base.slice(0, dot) : base)
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/[^A-Za-z0-9)]+$/, "")
    .trim();
  if (!/[A-Za-z0-9]/.test(stem)) stem = "attachment";
  const suffix = ext ? `.${ext}` : "";
  if (stem.length + suffix.length > INPUT_ATTACHMENT_NAME_MAX) stem = stem.slice(0, INPUT_ATTACHMENT_NAME_MAX - suffix.length).replace(/[^A-Za-z0-9]+$/, "");
  return `${stem}${suffix}`;
}
