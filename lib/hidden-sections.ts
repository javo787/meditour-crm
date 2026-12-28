// «Касания» и «Возврат» по решению владельца не показываются на части адресов.
// Список доменов меняется переменной SECTIONS_HIDDEN_HOSTS (через запятую).
import { requestIsFor } from "@/lib/restricted";

const DEFAULT_HIDDEN_HOSTS = "meditur.run.place,www.meditur.run.place";
const SECTION_PATHS = ["/dashboard/touches", "/dashboard/reactivation", "/api/reactivation"];

export function areSectionsHidden(headers: { get(name: string): string | null }): boolean {
  return requestIsFor(headers, process.env.SECTIONS_HIDDEN_HOSTS || DEFAULT_HIDDEN_HOSTS);
}

/** Адрес страницы или API одного из этих разделов. */
export function isSectionPath(pathname: string): boolean {
  return SECTION_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}
