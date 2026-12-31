import { ReactivationBoard } from "@/components/reactivation/reactivation-board";
import { getBoard } from "@/lib/reactivation-service";

export const dynamic = "force-dynamic";

export default async function ReactivationPage({ searchParams }: { searchParams?: { mode?: string } }) {
  return <ReactivationBoard board={await getBoard()} initialMode={searchParams?.mode === "promo" ? "promo" : "silent"} />;
}
