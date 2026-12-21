/**
 * MailCRM's API shapes, as the backend sends them (backend/src/modules/mailcrm). They are kept
 * here rather than in lib/types.ts because only the MailCRM screens use them.
 */

export type MailboxHealth = "ok" | "failing" | "unknown";
export type TlsMode = "ssl" | "starttls" | "plain";

export interface Mailbox {
  id: string;
  email: string;
  displayName: string;
  signature: string;
  /** Taken out of MAILCRM_MAILBOXES: kept for its history, can't send, can be deleted. */
  detached: boolean;
  paused: boolean;
  maxPerDay: number;
  waitMinutes: number;
  jitterSeconds: number;
  effectiveMaxPerDay: number;
  sentToday: number;
  pendingSlots: number;
  rampUpEnabled: boolean;
  rampUpStart: number;
  rampUpStep: number;
  rampUpPeriodDays: number;
  rampUpStartedAt: string | null;
  rampUpPausedAt: string | null;
  rampUpDay: number | null;
  health: MailboxHealth;
  lastTestOk: boolean | null;
  lastTestAt: string | null;
  lastTestError: string;
  lastSendError: string;
  lastSendAt: string | null;
  /** In MAILCRM_MAILBOXES, so it has a password to send with. */
  connected: boolean;
  /** Replies can be read (MAILCRM_IMAP_HOST is set). */
  imapConfigured: boolean;
  createdAt: string;
}

export interface MailboxUsage {
  campaigns: number;
  activeLeads: number;
  pendingSlots: number;
}

/**
 * GET settings/server-info: where every tracking link points. There is no Beacon relay or DNS setup
 * to choose (owner, 2026-12-11): every mailbox uses this one address.
 */
export interface ServerInfo {
  version: string;
  mode: "production" | "development";
  /** The API's public address. */
  baseUrl: string;
  /** The open pixel, tracked links and unsubscribe page of every email hang off this. */
  trackingBaseUrl: string;
}

export interface StageResult {
  name: string;
  ok: boolean;
  detail: string;
  raw: string[];
}

export interface DiagnosticReport {
  host: string;
  port: number;
  mode: TlsMode;
  ok: boolean;
  verdict: string;
  hints: string[];
  suggested_mode: TlsMode | null;
  alternate: DiagnosticReport | null;
  stages: StageResult[];
  duration_ms: number;
  timeouts?: { stage_seconds: number; total_seconds: number; elapsed_seconds: number; total_exhausted: boolean };
}

/** A mailbox's Zoho connection, as env sets it (read-only; no password). */
export interface SmtpAccount {
  mailboxId: string;
  /** The address is in MAILCRM_MAILBOXES. */
  inEnv: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpStartTls: boolean;
  smtpSsl: boolean;
  smtpUsername: string;
  imapHost: string;
  imapPort: number;
  imapUsername: string;
  imapSsl: boolean;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestError: string;
  lastSendError: string;
  lastSendAt: string | null;
  lastDiagnostic: DiagnosticReport | null;
  health: MailboxHealth;
}

export interface ConnectionTest {
  ok: boolean;
  smtp: { ok: boolean; error: string; detail: string };
  imap: { ok: boolean; error: string; detail: string };
  lastTestedAt: string;
}

export interface SendTestResult {
  ok: boolean;
  messageId?: string;
  relayResponse?: string;
  error?: string;
  message?: string;
  lastSendAt: string;
}

export interface MailboxUpdate {
  displayName?: string;
  signature?: string;
  maxPerDay?: number;
  waitMinutes?: number;
  jitterSeconds?: number;
  rampUpEnabled?: boolean;
  rampUpStart?: number;
  rampUpStep?: number;
  rampUpPeriodDays?: number;
}

// ---- Campaigns, steps and leads (Phase 2) ----

export type SequenceMode = "wait_for_all" | "asap";

export interface CampaignStats {
  /** Leads the queue can still send to (the progress denominator). */
  totalLeads: number;
  enrolled: number;
  emailsSent: number;
  scheduled: number;
  /** Fractions of emails sent, 0–1. */
  openRate: number;
  clickRate: number;
  /** Not counting out-of-office and auto-replies. */
  replies: number;
  sequences: number;
  personalizedSteps: number;
  bounced: number;
  unsubscribed: number;
  needsCustomEmail: number;
}

export interface Campaign {
  id: string;
  publicId: string;
  name: string;
  mailboxIds: string[];
  /** 0 = Monday … 6 = Sunday. */
  sendingDays: number[];
  sendingHoursStart: string;
  sendingHoursEnd: string;
  timezone: string | null;
  stopOnReply: boolean;
  paused: boolean;
  priority: number;
  trackOpens: boolean;
  trackClicks: boolean;
  addUnsubscribeHeader: boolean;
  addOneClickUnsubscribe: boolean;
  sendFirstAsText: boolean;
  sendAllAsText: boolean;
  customSequenceMode: SequenceMode;
  /** Leads per batch (0060, owner 2026-12-14): 1–10,000, 500 by default. While batchAuto is on, the automatic size. */
  batchSize: number;
  /** Automatic batches (0064, owner 2026-12-21): size and times worked out from the daily limits and the steps. */
  batchAuto: boolean;
  createdAt: string;
  updatedAt: string;
  stats: CampaignStats;
}

export type CampaignInput = Omit<Campaign, "id" | "publicId" | "createdAt" | "updatedAt" | "stats">;

export interface CampaignPage {
  items: Campaign[];
  total: number;
  page: number;
  pageSize: number;
}

export interface Variant {
  id: string;
  stepId: string;
  label: string;
  subject: string | null;
  body: string;
  isHtml: boolean | null;
  previewText: string | null;
  enabled: boolean;
  createdAt: string;
}

export interface Step {
  id: string;
  campaignId: string;
  /** 0-based: 0 is the first email. */
  position: number;
  subject: string | null;
  body: string;
  waitDays: number;
  isHtml: boolean | null;
  previewText: string | null;
  sequenceType: "standard" | "personalized";
  fallbackSubject: string | null;
  fallbackBody: string | null;
  createdAt: string;
  updatedAt: string;
  variants: Variant[];
}

export interface StepInput {
  subject?: string | null;
  body?: string;
  waitDays?: number;
  isHtml?: boolean | null;
  previewText?: string | null;
  sequenceType?: "standard" | "personalized";
  fallbackSubject?: string | null;
  fallbackBody?: string | null;
}

/** One event of a lead's timeline: a campaign send, a reply, or mailbox mail that names the lead. */
export interface Interaction {
  direction: "outbound" | "inbound";
  /** `sent` (a campaign step), `sent_external` (a mailbox wrote to the lead), `received`, `reply_marker`. */
  kind: "sent" | "sent_external" | "received" | "reply_marker";
  channel?: "mailcrm" | "mailbox";
  at: string;
  campaignId?: string;
  campaignName?: string;
  campaignPublicId?: string;
  subject?: string;
  snippet?: string;
  stepPosition?: number;
  mailboxId?: string | null;
  messageId?: string | null;
  threadId?: string | null;
  /** The Unibox conversation it lives in, when the mailbox has it. */
  uniboxThreadId?: string | null;
}

export interface PersonalizedState {
  stepId: string;
  stepPosition: number;
  /** The lead's custom email for this step, when written (null fields fall back to the step's). */
  subject: string | null;
  body: string | null;
  isHtml: boolean | null;
  written: boolean;
  alreadySent: boolean;
}

export const ENROLLMENT_STATUSES = ["active", "contacted", "completed", "bounced", "unsubscribed", "wrong_person", "needs_custom_email"] as const;
export type EnrollmentStatus = (typeof ENROLLMENT_STATUSES)[number];
export const LEAD_INTERESTS = ["interested", "not_interested", "out_of_office", "auto_reply"] as const;
export type LeadInterest = (typeof LEAD_INTERESTS)[number];

export interface CampaignLead {
  campaignLeadId: string;
  leadId: string;
  email: string;
  name: string;
  status: EnrollmentStatus;
  interest: LeadInterest | null;
  customData: Record<string, unknown>;
  enrolledAt: string;
  /** The lead's batch; null for a lead enrolled before batches. */
  batchNo: number | null;
  stage: "none" | "complete" | "step";
  /** The next step to send, 1-based. */
  stageStep: number | null;
  opened: boolean;
  clicked: boolean;
  replied: boolean;
  sendingPaused: boolean;
  pausedByMailbox: boolean;
  verificationStatus: string | null;
  provider: string | null;
  fromMailboxEmail: string | null;
  interactions: Interaction[];
  needsCustomEmail: boolean;
  personalized: PersonalizedState[];
}

export interface CampaignLeadPage {
  items: CampaignLead[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface LeadFilterCounts {
  total: number;
  status: Record<string, number>;
  interest: Record<string, number>;
  opened: number;
  clicked: number;
  replied: number;
  verification: Record<string, number>;
}

export interface LeadFilters {
  q?: string;
  status?: string;
  interest?: string;
  opened?: "yes" | "no";
  clicked?: "yes" | "no";
  replied?: "yes" | "no";
  verification?: string;
  /** One batch of the campaign. */
  batchId?: string;
}

export interface NewLead {
  email: string;
  name?: string;
  customData?: Record<string, string | number | boolean | null>;
}

export interface AddPreview {
  preview: true;
  totalValid: number;
  providers: Record<string, number>;
  totalFlagged: number;
  flagged: { invalidFormat: string[]; invalidFormatCount: number; duplicatesInBatch: number };
}

export interface AddResult {
  ok: true;
  added: number;
  alreadyEnrolled: number;
  duplicateLeads: string[];
  duplicatesInBatch: number;
  errors: number;
  results: { email: string; status: "added" | "already_enrolled" | "error"; leadId?: string; detail?: string }[];
  verificationQueued: boolean;
  /** Always 0 since batches (0060): a new lead waits for its batch's time or Send now. */
  queuedForScheduling: number;
}

// ---- Batches (0060, owner 2026-12-14; docs/mailcrm.md §5A.7) ----

export type BatchStatus = "scheduled" | "manual" | "sending" | "done" | "paused";

export interface CampaignBatch {
  id: string;
  number: number;
  leads: number;
  /** Leads that have had their first email of this campaign. */
  firstSent: number;
  /** Leads that can be sent to and haven't had their first email yet. */
  waiting: number;
  scheduledAt: string | null;
  /** In the campaign's zone; null for a Manual batch. */
  date: string | null;
  time: string | null;
  releasedAt: string | null;
  releasedBy: "time" | "manual" | "existing" | null;
  status: BatchStatus;
  /** For a Manual batch: the time "Set a time" starts on. */
  suggested: { date: string; time: string } | null;
}

export interface CampaignBatches {
  campaignId: string;
  batchSize: number;
  /** The zone the times are in: the campaign's, or UTC. */
  timezone: string;
  campaignState: "not_started" | "paused" | "running";
  batches: CampaignBatch[];
  next: { id: string; number: number; scheduledAt: string | null } | null;
  /** Leads in batches not yet sent. */
  waitingLeads: number;
  /** Automatic batches (0064): whether they are on, and the figures the size comes from. */
  auto: {
    on: boolean;
    /** Leads a batch takes once the mailboxes are warmed up. */
    batchSize: number;
    /** Sends a day the campaign's mailboxes allow. */
    dailyLimit: number;
    /** The 90% of it batches plan into. */
    usablePerDay: number;
    /** One email per step. */
    emailsPerLead: number;
  };
  /** Send now only: how many of the batch's leads went to the planner. */
  queued?: number;
}

export interface PreviewResult {
  subject: string;
  body: string;
  isHtml: boolean;
  previewText: string | null;
  stepPosition: number;
  variantLabel: string | null;
  trackingNote: string | null;
}

// ---- Queue and Schedule (Phase 3) ----

export interface QueueSlot {
  slotId: string;
  scheduledAt: string;
  scheduledDate: string;
  positionInDay: number;
  stepPosition: number;
  mailboxId: string;
  mailboxEmail: string;
  leadEmail: string;
  leadName: string;
  campaignTimezone: string;
}

export interface QueueSummary {
  totalSlots: number;
  firstScheduledDate: string | null;
  lastScheduledDate: string | null;
  slotsPerDay: { date: string; count: number }[];
  slotsPerMailbox: { mailboxId: string; mailboxEmail: string; count: number }[];
  incompleteLeads: number;
  totalLeads: number;
}

export interface TrackEvent {
  at: string;
  ip: string | null;
}

interface ScheduleItemBase {
  subject: string;
  stepPosition: number;
  stepId: string | null;
  body: string;
  isHtml: boolean;
  variantId: string | null;
  hasVariants: boolean;
  leadId: string;
  leadEmail: string;
  leadName: string;
  leadStatus: string;
  waitDays: number;
  campaignId: string;
  campaignName: string;
  campaignSendingDays: number[];
  campaignHoursStart: string;
  campaignHoursEnd: string;
  campaignWaitMinutes: number;
  campaignStopOnReply: boolean;
  campaignTimezone: string;
  mailboxId: string | null;
  mailboxEmail: string;
  mailboxDisplayName: string;
}

export interface SentItem extends ScheduleItemBase {
  type: "sent";
  logId: string;
  sentAt: string;
  sentDate: string;
  messageId: string;
  formatOverride: string | null;
  /** Filled only when asked for (includeEvents, or the detail). */
  opens: TrackEvent[];
  clicks: TrackEvent[];
  opened: boolean;
  clicked: boolean;
}

export interface ScheduledItem extends ScheduleItemBase {
  type: "scheduled";
  slotId: string;
  scheduledAt: string;
  scheduledDate: string;
  positionInDay: number;
  mailboxMaxPerDay: number;
}

export interface SenderStatus {
  running: boolean;
  lastScanAt: string | null;
  lastSentAt: string | null;
  sentSinceStart: number;
  pending: number;
}

export interface ScheduleStatus {
  testMode: boolean;
  mode: "production" | "development";
  serverTime: string;
  timeOffsetDays: number;
  nextSendAt: string | null;
  sender: SenderStatus;
  strategy: "priority" | "round_robin";
  queueMode: "v2" | "legacy";
  globalRecalcFinishedAt: string | null;
  rebuildPending: boolean;
}

export interface PreSendHookSettings {
  url: string;
  secretSet: boolean;
  onError: "allow" | "hold";
  scope: "first" | "all";
  fields: "minimal" | "contact";
}

export interface ScheduleStats {
  totalSent: number;
  totalScheduled: number;
  totalCampaigns: number;
  globalRecalcFinishedAt: string | null;
}

export interface CampaignOption {
  id: string;
  name: string;
  paused: boolean;
  priority: number;
  /** Paused with nothing ever sent: "Not started" (absent from an API older than 2026-12-11). */
  notStarted?: boolean;
}

// ---- Queue check and queue engine (docs/mailcrm.md §Queue audit) ----

export interface ValidationIssue {
  checkName: string;
  severity: "ERROR" | "WARNING";
  leadEmail: string;
  campaignName: string;
  details: string;
}

export interface QueueValidation {
  ok: true;
  totalSlotsChecked: number;
  totalLeadsChecked: number;
  totalCapacity: number;
  totalEmptySlots: number;
  mailboxStats: Record<string, { days: number; capacity: number; used: number; empty: number; maxPerDay: number; rampUpEnabled: boolean }>;
  issues: ValidationIssue[];
  passes: { checkName: string; subject: string; details: string }[];
  hasErrors: boolean;
  truncated: boolean;
}

export interface QueueIncident {
  id: string;
  codes: string[];
  severity: "critical" | "warning" | "info";
  status: "open" | "resolved";
  summary: {
    mode?: "v2" | "legacy";
    counts?: Record<string, number>;
    event?: string;
    from?: "v2" | "legacy";
    to?: "v2" | "legacy";
    source?: string;
    trigger?: string;
    trial?: { applied: boolean; error: string | null } | null;
  };
  detectedAt: string;
  resolvedAt: string | null;
  updatedAt: string;
}

export interface QueueEngine {
  mode: "v2" | "legacy";
  auditMode: "shadow" | "repair";
  latched: boolean;
  lastAuditAt: string | null;
  lastResult: "ok" | "violations" | null;
  repairs: number;
  legacyWins: number;
  unresolvedIncidents: number;
  lastIncident: { detectedAt: string; codes: string[]; resolved: boolean } | null;
  legacyAvailable: boolean;
  incidents: QueueIncident[];
}

export interface AuditReport {
  ok: boolean;
  violated: boolean;
  severity: "ok" | "warning" | "critical";
  codes: string[];
  violations: Record<string, number>;
}

// ---- Leads across campaigns (Leads page, lead page) ----

export const LEAD_LIST_STATUSES = [...ENROLLMENT_STATUSES, "invalid", "replied"] as const;
export type LeadListStatus = (typeof LEAD_LIST_STATUSES)[number];

export interface LeadCampaignInfo {
  campaignId: string;
  campaignPublicId: string;
  campaignName: string;
  enrolledAt: string;
  status: EnrollmentStatus;
  interest: LeadInterest | null;
  opened: boolean;
  clicked: boolean;
  replied: boolean;
  sendingPaused: boolean;
  pausedByMailbox: boolean;
  fromMailboxEmail: string | null;
}

export interface LeadListItem {
  id: string;
  email: string;
  name: string;
  provider: string | null;
  verificationStatus: string | null;
  createdAt: string;
  campaigns: LeadCampaignInfo[];
}

export interface LeadDetail extends LeadListItem {
  customData: Record<string, unknown>;
  updatedAt: string;
  interactions: Interaction[];
}

export interface LeadPage {
  items: LeadListItem[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

export interface LeadCounts {
  total: number;
  bad: number;
  byStatus: Record<string, number>;
  byInterest: Record<string, number>;
}

export interface RecoverResult {
  recovered: number;
  errors: { leadId: string; detail: "not_found" | "empty_email" | "duplicate_email" }[];
  recoveredIds: string[];
  verificationQueued: boolean;
}

// ---- Unibox ----

export const UNIBOX_STATUS_FILTERS = [
  "active",
  "contacted",
  "completed",
  "replied",
  "unsubscribed",
  "bounced",
  "interested",
  "not_interested",
  "out_of_office",
  "wrong_person",
  "auto_reply",
  "needs_custom_email",
] as const;
export type UniboxStatusFilter = (typeof UNIBOX_STATUS_FILTERS)[number];

export interface UniboxItem {
  threadId: string;
  mailboxId: string;
  mailboxEmail: string;
  subject: string;
  lastMessageSnippet: string;
  lastFrom: string;
  timestamp: string | null;
  isLeadThread: boolean;
  unreadLeadReply: boolean;
  /** 0063: a lead's reply nobody has answered yet, read or not. */
  needsReply: boolean;
  leadId: string | null;
  leadEmail: string | null;
  leadName: string | null;
  leadStatus: EnrollmentStatus | null;
  leadInterest: LeadInterest | null;
  campaignId: string | null;
}

export interface UniboxList {
  items: UniboxItem[];
  page: number;
  pageSize: number;
  total: number;
  /** Lead replies waiting for an answer, whatever the list's filters (the "Needs reply" pill). */
  needsReplyCount: number;
}

export interface UniboxMessage {
  id: string;
  direction: "outbound" | "inbound";
  from: string;
  fromName: string;
  to: string[];
  cc: string[];
  subject: string;
  snippet: string;
  bodyText: string | null;
  bodyHtml: string | null;
  timestamp: string;
  rfcMessageId: string | null;
  attachments: { filename: string; contentType: string; size: number }[];
}

export interface UniboxThread {
  threadId: string;
  mailboxId: string;
  mailboxEmail: string;
  subject: string;
  lastMessageTimestamp: string | null;
  unreadLeadReply: boolean;
  needsReply: boolean;
  lead: { id: string; email: string; name: string; status: EnrollmentStatus | null; interest: LeadInterest | null; campaignId: string | null } | null;
  messages: UniboxMessage[];
  hasMore: boolean;
}

export interface UniboxSyncStatus {
  imapConfigured: boolean;
  syncIntervalMinutes: number;
  initialListSyncInProgress: boolean;
  inflightMailboxIds: string[];
  lastRunAt: string | null;
  mailboxes: {
    mailboxId: string;
    email: string;
    initialSyncDone: boolean;
    lastSyncAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    oldestSyncedAt: string | null;
  }[];
}

// ---- Analytics (docs/mailcrm.md §Analytics) ----

/**
 * One day's totals. Days are the browser's days (the API is given its time zone). "Unique" opens and
 * clicks are distinct IP addresses (Quickly's chart lines); the rates use `emailsOpened` /
 * `emailsClicked`, the day's sends that were opened or clicked, so they can't pass 100%.
 */
export interface DayTotals {
  date: string;
  sent: number;
  emailsOpened: number;
  emailsClicked: number;
  totalOpens: number;
  uniqueOpens: number;
  totalClicks: number;
  uniqueClicks: number;
  totalReplies: number;
}

export interface LeaderboardRow {
  campaignId: string;
  campaignName: string;
  leads: number;
  sent: number;
  emailsOpened: number;
  emailsClicked: number;
  totalOpens: number;
  uniqueOpens: number;
  totalClicks: number;
  uniqueClicks: number;
  replies: number;
  allTimeSent: number;
  pending: number;
}

export interface LeaderboardPage {
  items: LeaderboardRow[];
  total: number;
  page: number;
  pageSize: number;
}

export type LeaderboardSort = "sent" | "replies" | "clicks" | "name";

export interface VariantStats {
  /** null = the step's own content. */
  variantId: string | null;
  label: string;
  /** 0 for the step's own content, then 1, 2… */
  index: number;
  enabled: boolean;
  sent: number;
  opens: number;
  clicks: number;
  replies: number;
  opportunities: number;
}

export interface StepStats {
  stepId: string;
  position: number;
  subject: string;
  sequenceType: "standard" | "personalized";
  totalSent: number;
  totalOpens: number;
  totalClicks: number;
  totalReplies: number;
  totalOpportunities: number;
  variants: VariantStats[];
}

export const SENT_FILTERS = ["all", "opened", "clicked", "replied", "interested", "not_opened", "bounced", "unsubscribed"] as const;
export type SentFilter = (typeof SENT_FILTERS)[number];

export interface SentRow {
  logId: string;
  sentAt: string;
  stepPosition: number;
  subject: string;
  leadId: string;
  leadEmail: string;
  leadName: string;
  leadStatus: string | null;
  interest: string | null;
  opened: boolean;
  clicked: boolean;
  replied: boolean;
  variantId: string | null;
  variantLabel: string | null;
  mailboxEmail: string | null;
}

export interface SentPage {
  items: SentRow[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}

// ---- Notifications (docs/mailcrm.md §Notifications) ----

export type NotificationCategory = "email" | "lead" | "system";

export interface McNotification {
  id: string;
  event: string;
  category: NotificationCategory | null;
  title: string;
  /** Light markdown: **bold** and *italic*. */
  message: string;
  leadId: string | null;
  campaignId: string | null;
  mailboxId: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface NotificationList {
  items: McNotification[];
  /** Every notification, and the unread ones: the tab counts. */
  total: number;
  unread: number;
  /** After the search, type and unread filters: for "Load more". */
  matching: number;
  /**
   * Each type's count for the type pills, under the tab and the search but not the picked type, so
   * the other pills keep their numbers. `unread` is the unread ones among them.
   */
  byEvent: NotificationEventCount[];
}

export interface NotificationEventCount {
  event: string;
  count: number;
  unread: number;
}

// ---- Health (docs/mailcrm.md §Health) ----

export interface HealthMailbox {
  id: string;
  email: string;
  displayName: string;
  paused: boolean;
  detached: boolean;
  connected: boolean;
  health: MailboxHealth;
  lastSendError: string;
  lastSendAt: string | null;
  lastTestOk: boolean | null;
  lastTestAt: string | null;
  lastTestError: string;
  effectiveMaxPerDay: number;
}

export interface HealthSmtpAccount {
  mailboxId: string;
  email: string;
  displayName: string;
  inEnv: boolean;
  imapConfigured: boolean;
  health: MailboxHealth;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestError: string;
  lastSendAt: string | null;
  lastSendError: string;
}

export interface HealthPayload {
  version: string;
  checkedAt: string;
  queue: {
    mode: "v2" | "legacy";
    auditMode: string;
    latched: boolean;
    lastAuditAt: string | null;
    lastResult: string | null;
    repairs: number;
    legacyWins: number;
    unresolvedIncidents: number;
    lastIncident: { detectedAt: string; codes: string[]; resolved: boolean } | null;
    legacyAvailable: boolean;
  };
  durableJobs: { queued: number; running: number; failedLastDay: number; oldestQueuedAt: string | null; activeByKind: Record<string, number> };
  dbPool: { total: number; idle: number; waiting: number };
  smtp: { host: string; port: number; ssl: boolean; startTls: boolean; imapHost: string; accounts: HealthSmtpAccount[] };
  mailboxes: HealthMailbox[];
  uniboxSync: UniboxSyncStatus;
  // The backend also sends aiFeatures and emailVerification; the panel shows neither (owner, 2026-12-11).
  flags: { testMode: boolean; mode: "production" | "development"; testTo: string };
}

// ---- Settings → API keys (Phase 6) ----

/** Settings → API keys: a key as listed. The key itself is sent once, when it is made. */
export interface ApiKey {
  id: string;
  name: string;
  /** Its first 12 characters, to tell keys apart. */
  prefix: string;
  /** `<area>:read` / `<area>:write`. */
  scopes: string[];
  revoked: boolean;
  lastUsedAt: string | null;
  /** Null = never expires. */
  expiresAt: string | null;
  createdAt: string;
  expired: boolean;
}

/** The answer to creating a key: the only time `key` is ever sent. */
export interface CreatedApiKey extends ApiKey {
  key: string;
  message: string;
}

/** An area of the API a key can be given; `write` is absent when the area is read-only. */
export interface ApiKeyArea {
  area: string;
  label: string;
  read: string;
  write?: string;
}
