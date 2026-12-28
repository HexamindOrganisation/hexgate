import { vi } from "vitest";

/** A ``window.location`` whose ``href`` a test can read after the page
 * "leaves". Undone by ``vi.unstubAllGlobals``. */
export function stubLocation() {
  const location = {
    origin: "https://app.test",
    pathname: "/",
    href: "",
  };
  vi.stubGlobal("location", location);
  return location;
}
