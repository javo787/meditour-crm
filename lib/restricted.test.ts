import { isSettingsHidden } from "./restricted";

const h = (host: string) => new Headers({ host });

describe("isSettingsHidden", () => {
  it("hides settings on the partner domain and for the partner password", () => {
    expect(isSettingsHidden(h("meditur.duckdns.org"))).toBe(true);
    expect(isSettingsHidden(h("MEDITUR.duckdns.org:443"))).toBe(true);
    expect(isSettingsHidden(h("meditur.onrender.com"), "partner")).toBe(true);
  });

  it("keeps settings for the owner elsewhere", () => {
    expect(isSettingsHidden(h("meditur.onrender.com"))).toBe(false);
  });
});
