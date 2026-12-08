-- =====================================================================
-- TejoTime — 0052_customer_encryption
--
-- Customer names and phone numbers are encrypted by the API before they are saved
-- (docs/customer-data-encryption.md), so the database, its backups and anyone browsing it hold only
-- scrambled text (`enc1:…`). The columns stay text and no queue function changes: a value copied from
-- one table to another is copied scrambled, and one phone number always scrambles to the same text,
-- so the unique rules on phone still hold.
--
--   * drops the two partial-match (trigram) indexes on `customer`. "Contains these letters" cannot be
--     asked of scrambled text; the owner's customer search now decrypts the store's own list and
--     filters it in the API. Left in place they would only slow every write down, indexing noise.
--
-- This migration encrypts nothing, because the key is not in the database. Existing rows keep working
-- as they are until `npm run encrypt:customers -- --apply` converts them.
-- Re-runnable.
-- =====================================================================

drop index if exists idx_customer_name_trgm;
drop index if exists idx_customer_phone_trgm;
