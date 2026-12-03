import { redirect } from "next/navigation";

// The CRM's own root page did the same: the app opens on its dashboard. src/proxy.ts answers
// /wacrm with a 307 before anything renders; this only runs if a request ever gets past it.
export default function WacrmIndex() {
  redirect("/wacrm/dashboard");
}
