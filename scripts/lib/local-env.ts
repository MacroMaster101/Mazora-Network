import { existsSync, readFileSync } from "node:fs";

/**
 * Every setting named in .env.example or .env, set to nothing. Next only fills
 * in settings that are missing, so starting it with these keeps a .env full of
 * live credentials out of a local or test run. Only the names are kept.
 */
export function blankSettings(): Record<string, string> {
  const names = [".env.example", ".env", ".env.local"]
    .filter((file) => existsSync(file))
    .flatMap((file) => [...readFileSync(file, "utf8").matchAll(/^#?\s*([A-Z][A-Z0-9_]+)\s*=/gm)].map((match) => match[1]!));
  return Object.fromEntries(names.map((name) => [name, ""]));
}
