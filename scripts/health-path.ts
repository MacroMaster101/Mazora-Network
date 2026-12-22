/**
 * The path of a health request, without its query.
 *
 * Cut from the text instead of parsed with `new URL`, which throws on addresses
 * such as "//". Nothing in the request handler catches that, so one malformed
 * request would stop the whole worker.
 */
export function requestPath(url: string | undefined): string {
  return (url || "/").split("?", 1)[0] || "/";
}
