-- 0050 — WACRM: every pipeline has its own currency (docs/wacrm.md §3.2, client 2026-12-03).
--
-- Before this, each deal picked its currency in the New deal form while the board, its analytics
-- and the dashboard added the values up in the ONE default currency (Settings → Deals & currency).
-- So ₹300 deals showed as "US$300" on a store whose default was USD. Now the currency belongs to
-- the pipeline: chosen when it is created, changeable in Manage pipeline, and every deal in it is
-- in that currency. The deal form no longer asks.
--
-- Idempotent: every step checks before it acts, so a re-run changes nothing.

-- 1. The column, filled for pipelines that exist: the currency most of its deals already use (ties
--    go to the newest deal's), else the default currency, else INR.
alter table wacrm_pipeline add column if not exists currency text;

update wacrm_pipeline p
   set currency = coalesce(
         (select d.currency from wacrm_deal d
           where d.pipeline_id = p.id and d.currency ~ '^[A-Z]{3}$'
           group by d.currency
           order by count(*) desc, max(d.created_at) desc
           limit 1),
         (select s.default_currency from wacrm_settings s where s.id),
         'INR')
 where p.currency is null;

alter table wacrm_pipeline alter column currency set default 'INR';
alter table wacrm_pipeline alter column currency set not null;
alter table wacrm_pipeline drop constraint if exists ck_wacrm_pipeline_currency;
alter table wacrm_pipeline add constraint ck_wacrm_pipeline_currency check (currency ~ '^[A-Z]{3}$');

-- 2. A deal in another currency than its pipeline takes the pipeline's. There are no exchange rates
--    here, so the AMOUNT is kept as written (₹300 becomes $300), only re-scaled where the two
--    currencies have a different number of decimals. The decimals mirror what Intl reports
--    (pipelines.service currencyDecimals): 0 for the yen and its like, 3 for the dinars, else 2.
with dec as (
  select d.id,
         case when d.currency in ('BIF','CLP','DJF','GNF','ISK','JPY','KMF','KRW','PYG','RWF','UGX','UYI','VND','VUV','XAF','XOF','XPF') then 0
              when d.currency in ('BHD','IQD','JOD','KWD','LYD','OMR','TND') then 3 else 2 end as from_dec,
         case when p.currency in ('BIF','CLP','DJF','GNF','ISK','JPY','KMF','KRW','PYG','RWF','UGX','UYI','VND','VUV','XAF','XOF','XPF') then 0
              when p.currency in ('BHD','IQD','JOD','KWD','LYD','OMR','TND') then 3 else 2 end as to_dec,
         p.currency as to_currency
    from wacrm_deal d
    join wacrm_pipeline p on p.id = d.pipeline_id
   where d.currency is distinct from p.currency
)
update wacrm_deal d
   set currency = dec.to_currency,
       -- updated_at is left alone: a relabel is not activity, and the dashboard's "idle deals" reads it.
       value_minor = round(d.value_minor * power(10::numeric, dec.to_dec - dec.from_dec))::bigint
  from dec
 where dec.id = d.id;

-- 3. The database keeps the two equal from now on: a deal's (pipeline, currency) must be its
--    pipeline's, and changing a pipeline's currency carries every deal in it along (ON UPDATE
--    CASCADE). The service re-scales value_minor first when the decimals differ.
alter table wacrm_pipeline drop constraint if exists uq_wacrm_pipeline_id_currency cascade;
alter table wacrm_pipeline add constraint uq_wacrm_pipeline_id_currency unique (id, currency);
alter table wacrm_deal drop constraint if exists fk_wacrm_deal_pipeline_currency;
alter table wacrm_deal add constraint fk_wacrm_deal_pipeline_currency
  foreign key (pipeline_id, currency) references wacrm_pipeline (id, currency)
  on update cascade on delete cascade;
