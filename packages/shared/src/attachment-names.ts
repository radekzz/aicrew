/**
 * Attachments (text files and images) of user inputs ("Add input"): names, types, image limits. Dependency-free and browser-safe: the
 * dashboard imports this file directly, so server validation and client sanitising cannot drift.
 */

/** Text formats accepted as input attachments. The only binary files accepted are images (below). */
export const INPUT_ATTACHMENT_EXTENSIONS = [
  "md", "markdown", "txt", "text", "log", "json", "jsonc", "csv", "tsv", "yaml", "yml", "xml", "toml", "ini", "cfg", "conf",
  "html", "htm", "css", "scss", "svg", "js", "jsx", "mjs", "cjs", "ts", "tsx", "cs", "py", "java", "kt", "swift", "go", "rs",
  "rb", "php", "c", "h", "cpp", "hpp", "cc", "m", "sql", "sh", "gd", "shader", "hlsl", "glsl", "uss", "uxml", "lua", "dart", "vue", "svelte",
] as const;

/** Image formats accepted as input attachments: the ones AI providers can look at. SVG counts as text. */
export const INPUT_IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "gif"] as const;
export const INPUT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const INPUT_IMAGES_TOTAL_MAX_BYTES = 15 * 1024 * 1024;
export const INPUT_IMAGES_MAX_COUNT = 10;

export const INPUT_ATTACHMENT_NAME_MAX = 120;
/** Allowed name: starts with a letter or digit; letters, digits, spaces and . _ ( ) + - only. */
export const INPUT_ATTACHMENT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._ ()+-]{0,119}$/;
const DISALLOWED = /[^A-Za-z0-9._ ()+-]/g;

export function attachmentExtension(name: string): string {
  return name.includes(".") ? name.split(".").pop()!.toLowerCase() : "";
}

/** True when an attachment with this name is an image (its content is base64, not text). */
export function isImageAttachmentName(name: string): boolean {
  return (INPUT_IMAGE_EXTENSIONS as readonly string[]).includes(attachmentExtension(name));
}

/** MIME type of an image, from its first bytes (null = not a supported image). */
export function sniffImageType(b: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | "image/gif" | null {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b[0] === 0x89 && ascii(1, 8) === "PNG\r\n\u001a\n") return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (ascii(0, 6) === "GIF87a" || ascii(0, 6) === "GIF89a") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

/** The MIME type an image name stands for (null = not an image name). */
export function imageTypeOfName(name: string): string | null {
  if (!isImageAttachmentName(name)) return null;
  const ext = attachmentExtension(name);
  return `image/${ext === "jpg" ? "jpeg" : ext}`;
}

/** The name with a free "-2", "-3"… suffix when it is taken (case-insensitive); pasted images are all called "image.png". */
export function uniqueAttachmentName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((t) => t.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; ; n++) {
    const suffix = `-${n}${ext}`;
    const candidate = `${stem.slice(0, INPUT_ATTACHMENT_NAME_MAX - suffix.length)}${suffix}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
}

/** Why a name is not accepted (null = accepted). */
export function inputAttachmentNameProblem(name: string): string | null {
  if (!INPUT_ATTACHMENT_NAME_RE.test(name) || name.includes("..")) return `use letters, digits, spaces and . _ - ( ) + only (max ${INPUT_ATTACHMENT_NAME_MAX} characters, no folders, starting with a letter or digit)`;
  if (!isImageAttachmentName(name) && !(INPUT_ATTACHMENT_EXTENSIONS as readonly string[]).includes(attachmentExtension(name)))
    return `only images (${INPUT_IMAGE_EXTENSIONS.join(", ")}) and text files are supported (${INPUT_ATTACHMENT_EXTENSIONS.join(", ")})`;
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
