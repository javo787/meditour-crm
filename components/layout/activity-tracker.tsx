"use client";

import { useEffect } from "react";
import { usePathname } from "next/navigation";

/** Отмечает в журнале, какую страницу открыл партнёр. */
export function ActivityTracker() {
  const pathname = usePathname();
  useEffect(() => {
    void fetch("/api/activity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: pathname }),
      keepalive: true,
    }).catch(() => {});
  }, [pathname]);
  return null;
}
