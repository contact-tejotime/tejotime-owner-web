import PageHeadSkeleton from "@/components/ui/skeletons/PageHeadSkeleton";
import TableSkeleton from "@/components/ui/skeletons/TableSkeleton";

/** /whatsapp — heading, tabs, then a table (the Send tab's store picker, History or Failed). */
export default function WhatsAppLoading() {
  return (
    <div className="wrap wide">
      <PageHeadSkeleton />
      <TableSkeleton rows={8} cols={6} section />
    </div>
  );
}
