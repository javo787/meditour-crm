import { ReactivationBoard } from "@/components/reactivation/reactivation-board";
import { getBoard } from "@/lib/reactivation-service";

export const dynamic = "force-dynamic";

export default async function ReactivationPage() {
  return <ReactivationBoard board={await getBoard()} />;
}
