import { isValidElement, type ReactElement, type ReactNode } from "react";

import DashboardLayout from "@/app/dashboard/layout";
import DashboardPage from "@/app/dashboard/page";
import { AppBadgeSync } from "@/components/layout/app-badge-sync";
import { Sidebar } from "@/components/layout/sidebar";
import { Topbar } from "@/components/layout/topbar";
import { KpiBar } from "@/components/leads/kpi-bar";

let host = "";
jest.mock("next/headers", () => ({ headers: () => new Headers({ host }) }));
jest.mock("next-auth", () => ({ getServerSession: async () => ({}) }));
jest.mock("@/lib/auth", () => ({ authOptions: {} }));
jest.mock("@/lib/db", () => ({ getDueTouchCount: async () => 24, getLeadsByStage: async () => ({}) }));
jest.mock("@/components/leads/kanban-board", () => ({ KanbanBoard: () => null }));

// Свойства первого элемента этого типа в дереве, которое вернул серверный компонент.
function propsOf(node: ReactNode, type: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(node)) return node.map((n) => propsOf(n, type)).find(Boolean);
  if (!isValidElement(node)) return undefined;
  const element = node as ReactElement<Record<string, unknown>>;
  return element.type === type ? element.props : propsOf(element.props.children as ReactNode, type);
}

describe.each([
  ["meditur.onrender.com", false, 24],
  ["meditur.run.place", true, 0],
  ["www.meditur.run.place", true, 0],
])("CRM on %s", (address, hidden, dueCount) => {
  beforeEach(() => {
    host = address;
  });

  it("passes the right menu and counter to the layout", async () => {
    const tree = await DashboardLayout({ children: null });
    for (const part of [Sidebar, Topbar]) {
      expect(propsOf(tree, part)).toMatchObject({ hideSections: hidden, dueCount });
    }
    expect(propsOf(tree, AppBadgeSync)).toMatchObject({ count: dueCount });
  });

  it("shows the overdue tile on the funnel only where Касания exist", async () => {
    expect(propsOf(await DashboardPage(), KpiBar)).toMatchObject({ showTouches: !hidden });
  });
});
