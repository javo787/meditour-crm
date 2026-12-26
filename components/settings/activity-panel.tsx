"use client";

import { useState } from "react";
import { Eye } from "lucide-react";

import { SettingsCard } from "@/components/settings/settings-card";
import { Button } from "@/components/ui/button";

interface Data {
  week: { days: number; logins: number; views: number; actions: number };
  items: { ts: string; title: string; ip: string; device: string }[];
}

export function ActivityPanel() {
  const [data, setData] = useState<Data | null>(null);
  const [message, setMessage] = useState("");

  async function load() {
    setMessage("Загрузка…");
    const res = await fetch("/api/activity", { cache: "no-store" }).catch(() => null);
    if (res?.ok) {
      setData(await res.json());
      setMessage("");
    } else {
      setData(null);
      setMessage(res?.status === 401 ? "Сначала откройте «Журналы» выше паролем раздела." : "Не удалось загрузить.");
    }
  }

  return (
    <SettingsCard
      icon={Eye}
      title="Действия партнёра"
      description="Входы, открытые страницы и изменения. Хранятся 90 дней."
      action={
        <Button size="sm" variant="outline" onClick={load}>
          {data ? "Обновить" : "Показать"}
        </Button>
      }
    >
      {message && <p className="text-sm text-muted-foreground">{message}</p>}
      {data && (
        <>
          <p className="text-sm font-medium">
            За 7 дней: дней с активностью {data.week.days}, входов {data.week.logins}, открытий {data.week.views},
            изменений {data.week.actions}
          </p>
          {data.items.length === 0 && <p className="text-sm text-muted-foreground">Пока записей нет.</p>}
          <ul className="flex max-h-96 flex-col gap-3 overflow-y-auto">
            {data.items.map((item, index) => (
              <li key={index} className="text-sm">
                <p className="break-words">{item.title}</p>
                <p className="text-xs text-muted-foreground">
                  {new Date(item.ts).toLocaleString("ru-RU")} · {item.device} · {item.ip}
                </p>
              </li>
            ))}
          </ul>
        </>
      )}
    </SettingsCard>
  );
}
