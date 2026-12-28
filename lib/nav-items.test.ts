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

describe("sections removed from the CRM", () => {
  it.each([false, true])("keeps Касания and Возврат out of the menu (hideSettings=%s)", (hideSettings) => {
    const hrefs = visibleNavItems(hideSettings).map((i) => i.href);
    expect(hrefs).not.toContain("/dashboard/touches");
    expect(hrefs).not.toContain("/dashboard/reactivation");
    expect(hrefs).toEqual(expect.arrayContaining(["/dashboard", "/dashboard/leads", "/dashboard/plans"]));
  });
});
