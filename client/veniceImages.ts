import { canonicalModelPath } from "../utils/modelPaths";

export function isVeniceImageRoute(selector: string): boolean {
  const canonical = canonicalModelPath(selector);
  return canonical !== null &&
    new URLSearchParams(canonical).get("url")?.replace(/\/$/, "") === "https://api.venice.ai/api/v1";
}

const compatibleFields = new Set([
  "model", "prompt", "n", "resolution", "aspect_ratio", "quality", "response_format",
]);

/** Adapt only requests that use a native sizing option and whose remaining
 * fields can be carried over without changing their meaning. */
export function veniceImageRequest(method: string, path: string, body: unknown) {
  if (method.toUpperCase() !== "POST" || !/^\/(?:v1\/)?images\/generations\/?$/.test(path)) return;
  if (!body || typeof body !== "object" || Array.isArray(body)) return;
  const { model, resolution, aspect_ratio, n, response_format, ...rest } = body as Record<string, unknown>;
  if (typeof model !== "string" || (typeof resolution !== "string" && typeof aspect_ratio !== "string")) return;
  if (Object.keys(body).some(key => !compatibleFields.has(key))) return;
  if (response_format !== undefined && response_format !== "b64_json") return;
  if (n !== undefined && (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 4)) return;
  return {
    model,
    path: path.startsWith("/v1/") ? "/v1/image/generate" : "/image/generate",
    body: { ...rest, model, resolution, aspect_ratio, ...(n === undefined ? {} : { variants: n }) },
  };
}

export async function normalizeVeniceImageResponse(response: Response): Promise<Response> {
  if (!response.headers.get("content-type")?.includes("application/json") || !response.body) return response;
  const text = await response.text();
  let result = text;
  try {
    const body = JSON.parse(text);
    if (Array.isArray(body?.images) && body.images.every((image: unknown) => typeof image === "string")) {
      const { images, request: _request, timing: _timing, ...rest } = body;
      result = JSON.stringify({ ...rest, created: rest.created ?? Math.floor(Date.now() / 1000),
        data: images.map((b64_json: string) => ({ b64_json })) });
    }
  } catch {
    // Leave malformed JSON for the caller to diagnose.
  }
  const headers = new Headers(response.headers);
  for (const name of ["content-length", "content-encoding", "etag", "content-md5", "digest", "content-digest", "repr-digest"]) headers.delete(name);
  return new Response(result, { status: response.status, statusText: response.statusText, headers });
}
