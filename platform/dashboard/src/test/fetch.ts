import { vi } from "vitest";

export function json(body: unknown, status = 200): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Stubs ``fetch`` by path prefix; anything not listed is signed out (401). */
export function stubRoutes(
  routes: Record<string, (init?: RequestInit) => Response>,
) {
  return vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const path = Object.keys(routes).find((p) => url.startsWith(p));
    return path ? routes[path](init) : json({ detail: "x" }, 401);
  });
}
