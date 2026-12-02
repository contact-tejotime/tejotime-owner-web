/**
 * Links from WACRM back into the admin panel. Named here because the panel's own pages share names
 * with CRM screens (`/dashboard`), and `npm run check:wacrm` refuses a bare "/dashboard" link in
 * WACRM's code: that almost always means a CRM link that lost its `/wacrm` prefix.
 */
export const ADMIN_HOME = "/dashboard";

/** The panel's Team page, where admins (and so WACRM's owners) are added and removed. */
export const ADMIN_TEAM = "/team";
