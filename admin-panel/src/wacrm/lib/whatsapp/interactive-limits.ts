/**
 * WhatsApp's limits on interactive messages (buttons and lists), from the CRM's meta-api.ts. WACRM
 * keeps only this piece in the panel: the Meta API client itself runs on the backend
 * (backend/src/integrations/whatsapp.ts), which enforces the same limits again before sending.
 */
export const INTERACTIVE_LIMITS = {
  maxButtons: 3,
  buttonTitleMaxLength: 20,
  maxListSections: 10,
  maxListRowsTotal: 10,
  listRowTitleMaxLength: 24,
  listRowDescriptionMaxLength: 72,
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
} as const
