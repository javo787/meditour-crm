// Разделы, убранные из CRM по решению владельца. Код и данные остаются:
// чтобы вернуть раздел, удалите его адреса из этого списка.
const HIDDEN = ["/dashboard/touches", "/dashboard/reactivation", "/api/reactivation"];

export function isHiddenSection(pathname: string): boolean {
  return HIDDEN.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}
