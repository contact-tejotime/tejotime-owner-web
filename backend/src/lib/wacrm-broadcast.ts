/**
 * Pure pieces of WACRM broadcasts (docs/wacrm.md "Broadcasts"), kept free of the database so they
 * are unit-testable: the CRM's audience and variable shapes, its per-contact variable resolution,
 * and how a WhatsApp Messaging batch and message status read in the CRM's words.
 */

export type CustomFieldOperator = 'is' | 'is_not' | 'contains';

/** The CRM's AudienceConfig, without the CSV type: contacts are stores, never typed-in numbers. */
export interface AudienceConfig {
  type: 'all' | 'tags' | 'custom_field';
  tagIds?: string[];
  customField?: { fieldId: string; operator: CustomFieldOperator; value: string };
  excludeTagIds?: string[];
}

export interface VariableMapping {
  type: 'static' | 'field' | 'custom_field';
  value: string;
}

export interface VariableContact {
  name: string;
  phone: string;
  email: string | null;
  company: string | null;
}

/** Keys are typically "1","2",…: a numeric-aware sort keeps {{1}} before {{10}} (the CRM's rule). */
export function variableKeys(variables: Record<string, VariableMapping>): string[] {
  return Object.keys(variables).sort((a, b) => {
    const an = Number(a);
    const bn = Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    return a.localeCompare(b);
  });
}

/**
 * One contact's body values — the CRM's `resolveVariables`: a static value as typed, a contact
 * field from the store's contact card, a custom field from the values stored about that store
 * (missing → '').
 *
 * `order` is the template body's own placeholder order (extractTemplateVariables), which is what
 * the send builder pairs values with. The CRM sorted the mapping's keys instead, which is the same
 * for {{1}}, {{2}}… but not for named placeholders ({{name}} before {{city}} in the body would be
 * sent the other way round). Without `order`, the CRM's sort is kept.
 */
export function resolveVariables(
  variables: Record<string, VariableMapping>,
  contact: VariableContact,
  customValues?: Map<string, string>,
  order?: string[],
): string[] {
  return (order ?? variableKeys(variables)).map((key) => {
    const v = variables[key];
    if (!v) return '';
    if (v.type === 'static') return v.value;
    if (v.type === 'field') {
      const fields: Record<string, string | null | undefined> = {
        name: contact.name,
        phone: contact.phone,
        email: contact.email,
        company: contact.company,
      };
      return fields[v.value] ?? '';
    }
    return customValues?.get(v.value) ?? '';
  });
}

export type BatchStatus = 'draft' | 'scheduled' | 'sending' | 'completed' | 'cancelled';
export type BroadcastStatus = 'draft' | 'scheduled' | 'sending' | 'sent' | 'failed' | 'cancelled';

/**
 * A batch's status in the CRM's words. A finished batch is 'sent', or 'failed' when every message
 * failed (the CRM's rule); 'cancelled' is new — the CRM could not stop a broadcast.
 */
export function broadcastStatus(status: BatchStatus, counts: { total: number; failed: number }): BroadcastStatus {
  if (status === 'completed') return counts.total > 0 && counts.failed >= counts.total ? 'failed' : 'sent';
  return status;
}

export type RecipientStatus = 'pending' | 'sent' | 'delivered' | 'read' | 'replied' | 'failed' | 'skipped' | 'cancelled';

/** A `whatsapp_message` status as a broadcast recipient's: queued and sending are both 'pending'. */
export function recipientStatus(status: string): RecipientStatus {
  if (status === 'queued' || status === 'sending') return 'pending';
  return status as RecipientStatus;
}
