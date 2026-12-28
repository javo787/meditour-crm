import { FileText } from "lucide-react";

import { NAV_ITEMS, visibleNavItems } from "@/components/layout/nav-items";

describe("NAV_ITEMS", () => {
  it("has Планы right before Настройки", () => {
    const hrefs = NAV_ITEMS.map((i) => i.href);
    const plans = NAV_ITEMS.find((i) => i.href === "/dashboard/plans");
    expect(plans?.label).toBe("Планы");
    expect(plans?.icon).toBe(FileText);
    expect(plans?.exact).toBe(false);
    expect(hrefs.indexOf("/dashboard/plans")).toBe(hrefs.indexOf("/dashboard/settings") - 1);
    expect(hrefs.indexOf("/dashboard/plans")).toBe(hrefs.indexOf("/dashboard/leads") + 1);
  });
});

describe("«Возврат» in the menu", () => {
  it("sits right after Касания", () => {
    const hrefs = NAV_ITEMS.map((i) => i.href);
    expect(hrefs.indexOf("/dashboard/reactivation")).toBe(hrefs.indexOf("/dashboard/touches") + 1);
    expect(NAV_ITEMS.find((i) => i.href === "/dashboard/reactivation")?.label).toBe("Возврат");
  });
});

describe("Касания and Возврат in the menu by address", () => {
  const hrefs = (hideSettings: boolean, hideSections?: boolean) =>
    visibleNavItems(hideSettings, hideSections).map((i) => i.href);

  it("shows them where the address does not hide them", () => {
    expect(hrefs(false)).toEqual(expect.arrayContaining(["/dashboard/touches", "/dashboard/reactivation"]));
  });

  it.each([false, true])("removes them where it does (hideSettings=%s)", (hideSettings) => {
    expect(hrefs(hideSettings, true)).not.toContain("/dashboard/touches");
    expect(hrefs(hideSettings, true)).not.toContain("/dashboard/reactivation");
    expect(hrefs(hideSettings, true)).toEqual(expect.arrayContaining(["/dashboard", "/dashboard/leads"]));
  });
});
