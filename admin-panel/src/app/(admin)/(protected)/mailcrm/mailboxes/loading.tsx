import Skeleton from "@/components/ui/skeletons/Skeleton";
import { CardSkeleton } from "@/components/ui/skeletons/CardSkeletons";

/** /mailcrm/mailboxes inside the MailCRM layout: the toolbar, then the list beside the detail panel. */
export default function MailboxesLoading() {
  return (
    <>
      <Skeleton width={160} height={20} radius={6} style={{ marginBottom: 16 }} />
      <div className="mc-split">
        <div className="mc-mailbox-list">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} height={104} radius={14} />
          ))}
        </div>
        <CardSkeleton lines={8} />
      </div>
    </>
  );
}
