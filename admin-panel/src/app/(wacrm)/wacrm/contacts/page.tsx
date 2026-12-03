'use client';

// WACRM (docs/wacrm.md "Contacts"): the contacts are TejoTime's stores, read-only, with demo stores
// left out. The list shows each store's name, its WhatsApp number (or its phone), a link to its public
// page and when it was made (client, 2026-12-03: no "Owner" suffix, no Email / Company / Tags
// columns). The CRM's Add contact, Import, row Edit / Delete and bulk delete are gone: a store is
// changed in the admin panel's Stores pages. So are the tag filter and the Custom fields button
// (client, 2026-12-03: WACRM has no tags or custom fields). Notes and deals about a store still work,
// in the detail sheet.

import { useState, useEffect, useCallback, useRef } from 'react';
import { toast } from 'sonner';
import type { Contact } from '@wacrm/types';
import { Button } from '@wacrm/components/ui/button';
import { Input } from '@wacrm/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@wacrm/components/ui/table';
import {
  Search,
  Loader2,
  Users,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
} from 'lucide-react';
import { ContactDetailView } from '@wacrm/components/contacts/contact-detail-view';
import { useLocale, useTranslations } from 'next-intl';
import { wacrmFetch } from '@wacrm/data/client';
import { pageAfterShrink } from '@wacrm/lib/contacts/page-bounds';
import { frontendUrl } from '@/lib/frontend-url';

// The customer site, where every store's page lives at /<its phone> (empty in a production build
// without NEXT_PUBLIC_FRONTEND_URL, which then shows no link rather than one into this panel).
const FRONTEND_URL = frontendUrl();

/**
 * The store's name. A contact's `name` is its owner login's, which Create store saves as
 * "<store> Owner" and nothing edits, so the store's own name is shown instead; the owner name,
 * without that suffix, only stands in for a store with no name.
 */
function storeName(contact: Contact): string {
  return contact.company?.trim() || (contact.name ?? '').replace(/\s+owner$/i, '').trim();
}

/** The store's public page, opened from the Visit store column. */
function storePageUrl(contact: Contact): string | null {
  const phone = contact.store?.phone?.replace(/\D/g, '');
  return FRONTEND_URL && phone ? `${FRONTEND_URL}/${phone}` : null;
}

const PAGE_SIZE = 25;

interface ContactPage {
  contacts: Contact[];
  total: number;
}

export default function ContactsPage() {
  const t = useTranslations('Contacts.page');
  const locale = useLocale();

  const [contacts, setContacts] = useState<Contact[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [totalCount, setTotalCount] = useState(0);

  // Modals
  const [detailOpen, setDetailOpen] = useState(false);
  const [detailContactId, setDetailContactId] = useState<string | null>(null);

  // Guards against out-of-order fetch responses: each fetchContacts run
  // claims a sequence number and only the latest is allowed to commit its
  // results. Without this, typing in the search box could let a slower
  // earlier request resolve last and render stale rows.
  const fetchSeq = useRef(0);

  const fetchContacts = useCallback(async () => {
    const seq = ++fetchSeq.current;
    setLoading(true);

    // One request: the server searches (owner name, store, email, and the number when the search
    // is one) and pages (1-based).
    const { data, error } = await wacrmFetch<ContactPage>('/contacts', {
      query: {
        search: search.trim() || undefined,
        page: page + 1,
        pageSize: PAGE_SIZE,
      },
    });
    if (seq !== fetchSeq.current) return; // superseded by a newer fetch
    if (error || !data) {
      toast.error(t('toastFailedLoad'));
      setLoading(false);
      return;
    }

    setTotalCount(data.total);
    const boundedPage = pageAfterShrink(page, data.total, PAGE_SIZE, true);
    if (data.contacts.length === 0 && boundedPage !== page) {
      setPage(boundedPage);
      return;
    }

    setContacts(data.contacts);
    setLoading(false);
  }, [page, search, t]);

  // Each setter inside runs inside an async promise completion, not
  // synchronously in the effect body, so the cascade the lint rule warns
  // about doesn't apply here.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchContacts();
  }, [fetchContacts]);

  function openDetail(contactId: string) {
    setDetailContactId(contactId);
    setDetailOpen(true);
  }

  const totalPages = Math.ceil(totalCount / PAGE_SIZE);
  const hasNext = page < totalPages - 1;
  const hasPrev = page > 0;
  const hasActiveFilters = search.trim().length > 0;

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h1 className="text-2xl font-bold text-foreground">{t('title')}</h1>
        <p className="text-sm text-muted-foreground mt-1">
          {totalCount > 0 ? t('subtitle', { count: totalCount }) : t('subtitleZero')}
        </p>
        <p className="text-xs text-muted-foreground mt-1">{t('storesHint')}</p>
      </div>

      {/* Search */}
      <div className="relative w-full max-w-sm">
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-4 text-muted-foreground" />
        <Input
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            // Reset pagination when the query changes — the result
            // set shrinks/grows, page N may no longer be valid.
            setPage(0);
          }}
          placeholder={t('searchPlaceholder')}
          className="pl-8 bg-card border-border text-foreground placeholder:text-muted-foreground"
        />
      </div>

      {/* Table */}
      <div className="rounded-lg border border-border overflow-hidden">
        <Table>
          <TableHeader>
            <TableRow className="border-border hover:bg-transparent">
              <TableHead className="text-muted-foreground">{t('tableColumns.name')}</TableHead>
              <TableHead className="text-muted-foreground">{t('tableColumns.phone')}</TableHead>
              <TableHead className="text-muted-foreground">{t('tableColumns.visitStore')}</TableHead>
              <TableHead className="text-muted-foreground hidden lg:table-cell">{t('tableColumns.createdAt')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow className="border-border">
                <TableCell colSpan={4} className="text-center py-12">
                  <div className="flex flex-col items-center gap-2">
                    <Loader2 className="size-6 animate-spin text-primary" />
                    <p className="text-sm text-muted-foreground">{t('loading')}</p>
                  </div>
                </TableCell>
              </TableRow>
            ) : contacts.length === 0 ? (
              <TableRow className="border-border">
                <TableCell colSpan={4} className="text-center py-12">
                  <div className="flex flex-col items-center gap-2">
                    <Users className="size-8 text-muted-foreground" />
                    <p className="text-sm text-muted-foreground">
                      {hasActiveFilters
                        ? t('noContactsMatch')
                        : t('noStoresYet')}
                    </p>
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              contacts.map((contact) => (
                <TableRow
                  key={contact.id}
                  className="border-border hover:bg-muted/50 cursor-pointer"
                  onClick={() => openDetail(contact.id)}
                >
                  <TableCell className="text-foreground font-medium">
                    {storeName(contact) || <span className="text-muted-foreground italic">{t('unnamed')}</span>}
                  </TableCell>
                  <TableCell className="text-muted-foreground font-mono text-xs">
                    {contact.phone}
                  </TableCell>
                  <TableCell>
                    {(() => {
                      const url = storePageUrl(contact);
                      return url ? (
                        <a
                          href={url}
                          target="_blank"
                          rel="noopener noreferrer"
                          // The row opens the store's detail sheet; this opens its page instead.
                          onClick={(e) => e.stopPropagation()}
                          title={t('visitStoreTitle', { name: storeName(contact) || t('unnamed') })}
                          aria-label={t('visitStoreTitle', { name: storeName(contact) || t('unnamed') })}
                          className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-primary"
                        >
                          <ExternalLink className="size-4" />
                        </a>
                      ) : (
                        <span className="text-muted-foreground text-xs">-</span>
                      );
                    })()}
                  </TableCell>
                  <TableCell className="text-muted-foreground text-xs hidden lg:table-cell">
                    {new Date(contact.created_at).toLocaleDateString(locale, {
                      month: 'short',
                      day: 'numeric',
                      year: 'numeric',
                    })}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="flex items-center justify-between">
          <p className="text-xs text-muted-foreground">
            {t('showingPagination', {
              start: page * PAGE_SIZE + 1,
              end: Math.min((page + 1) * PAGE_SIZE, totalCount),
              total: totalCount
            })}
          </p>
          <div className="flex items-center gap-1">
            <Button
              variant="outline"
              size="icon-sm"
              disabled={!hasPrev}
              onClick={() => setPage((p) => p - 1)}
              className="border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
            >
              <ChevronLeft className="size-4" />
            </Button>
            <span className="text-xs text-muted-foreground px-2">
              {t('pageCount', { page: page + 1, total: totalPages })}
            </span>
            <Button
              variant="outline"
              size="icon-sm"
              disabled={!hasNext}
              onClick={() => setPage((p) => p + 1)}
              className="border-border text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-30"
            >
              <ChevronRight className="size-4" />
            </Button>
          </div>
        </div>
      )}

      {/* Contact Detail Sheet */}
      <ContactDetailView
        open={detailOpen}
        onOpenChange={setDetailOpen}
        contactId={detailContactId}
      />
    </div>
  );
}
