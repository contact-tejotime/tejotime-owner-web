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
  trackingDomain: string | null;
  beaconConnected: boolean;
  beaconBaseUrl: string | null;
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

/** Where a mailbox's tracking links point: the app's address, a Beacon relay, or its own hostname (DNS). */
export type TrackingMode = "app" | "beacon" | "dns";

/** GET settings/server-info: what the tracking options need to explain themselves. */
export interface ServerInfo {
  version: string;
  mode: "production" | "development";
  /** The API's public address. */
  baseUrl: string;
  /** Where links go for a mailbox on the app address. */
  trackingBaseUrl: string;
  /** The hostname a tracking domain's CNAME points at. */
  cnameTarget: string;
  /** MAILCRM_TRACKING_CNAME_UI: whether DNS setup is offered. */
  customTrackingCnameUiEnabled: boolean;
  /** Where a reverse proxy issuing certificates on demand asks about a hostname. */
  tlsAskUrl: string;
}

/** GET settings/verify-tracking-domain. */
export type VerifyDomainResult = { ok: true } | { ok: false; error: string };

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
  trackingDomain?: string | null;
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
export const VERIFICATION_STATUSES = ["pending", "valid", "invalid", "catch_all", "unknown", "risky"] as const;

export interface CampaignLead {
  campaignLeadId: string;
  leadId: string;
  email: string;
  name: string;
  status: EnrollmentStatus;
  interest: LeadInterest | null;
  customData: Record<string, unknown>;
  enrolledAt: string;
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
  queuedForScheduling: number;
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
  /** After the search, category and unread filters: for "Load more". */
  matching: number;
}

export interface NotificationConfig {
  enabled: boolean;
  notificationEmail: string;
  /** None chosen = every event. */
  events: string[];
  rateLimitPerHour: number;
  senderMailboxId: string | null;
}

// ---- Health (docs/mailcrm.md §Health) ----

export type ProbeStatus = "ok" | "error";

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
  trackingDomain: string | null;
  trackingDomainStatus: ProbeStatus | null;
  beaconConnected: boolean;
  beaconBaseUrl: string | null;
  beaconStatus: ProbeStatus | null;
  beaconRegistrationExpected: number | null;
  beaconRegistrationActual: number | null;
  beaconRegistrationOk: boolean | null;
  beaconRegistrationNote: string | null;
  beaconRegistrationRepaired: boolean;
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
  aiFeatures: { id: string; label: string; enabled: boolean; apiKeySet: boolean; connectionTested: boolean; lastError: string; lastErrorAt: string | null }[];
  emailVerification: { enabled: boolean; provider: string; apiKeySet: boolean; connectionTested: boolean; lastError: string; lastErrorAt: string | null };
  flags: { testMode: boolean; mode: "production" | "development"; testTo: string };
  beaconReconciliation: { repairedMailboxIds: string[] };
}

// ---- Settings → AI, email verification, webhooks and known IPs (Phase 6) ----

export interface AiProviderInfo {
  value: string;
  label: string;
  /** Whether the provider lists its models over the API; otherwise the model is typed in. */
  listsModels: boolean;
  /** An example model name, for a provider that doesn't list them. */
  modelHint: string | null;
  /** A second setting, stored as `endpoint`: Azure's resource endpoint or Bedrock's region. */
  extra: { kind: "endpoint" | "region"; label: string; placeholder: string } | null;
}

export interface AiFeature {
  id: string;
  label: string;
  description: string;
  enabled: boolean;
  provider: string;
  model: string;
  endpoint: string;
  apiKeySet: boolean;
  apiKeyMasked: string;
  /** The saved settings passed "Test connection". */
  connectionTested: boolean;
  lastError: string;
  lastErrorAt: string | null;
}

export interface AiModel {
  id: string;
  name: string;
}

export type VerificationProvider = "mailtester" | "custom";

export interface VerificationSettings {
  enabled: boolean;
  provider: VerificationProvider;
  providers: { value: VerificationProvider; label: string }[];
  apiKeySet: boolean;
  apiKeyMasked: string;
  customUrl: string;
  customMethod: "GET" | "POST";
  customFieldPath: string;
  customValidValues: string[];
  customInvalidValues: string[];
  connectionTested: boolean;
  lastError: string;
  lastErrorAt: string | null;
}

/** One address in the custom API's test: what the API answered and what MailCRM makes of it. */
export interface CustomVerificationResult {
  email: string;
  source: "user" | "inbox" | "lead" | "synthetic";
  status: "valid" | "invalid" | "risky" | "catch_all" | "unknown";
  rawFieldValue: unknown;
  rawResponse: unknown;
  message: string;
}

export interface Webhook {
  id: string;
  url: string;
  secretSet: boolean;
  /** Empty = every event, including ones added later. */
  events: string[];
  active: boolean;
  description: string;
  createdAt: string;
  updatedAt: string;
}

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

/** Settings → MCP: where the API and the MCP endpoint are, the tools, and client configs. */
export interface McpSetup {
  apiBaseUrl: string;
  mcpHttpUrl: string;
  serverName: string;
  tools: { name: string; description: string; scope: string }[];
  cursorDirectFragment: Record<string, unknown>;
  cursorMcpFragment: Record<string, unknown>;
}

/** A test or simulated delivery: the receiver's answer and the payload that was sent. */
/** Settings → Setup → Backups (GET settings/backup/config). */
export interface BackupRun {
  at: string;
  trigger: "manual" | "schedule";
  ok: boolean;
  sizeBytes: number | null;
  encrypted: boolean;
  copy: string | null;
  copyError: string | null;
  webhookOk: boolean | null;
  webhookError: string | null;
  error: string | null;
  durationMs: number;
}

export interface BackupConfig {
  scheduleEnabled: boolean;
  cron: string;
  cronValid: boolean;
  timezone: string;
  nextRunAt: string | null;
  keepCopies: boolean;
  keepCount: number;
  sendWebhook: boolean;
  webhookUrl: string;
  webhookAuthConfigured: boolean;
  webhookAuthMasked: string;
  encrypt: boolean;
  encryptionConfigured: boolean;
  hint: string;
  lastRun: BackupRun | null;
  running: boolean;
}

export interface BackupCopy {
  name: string;
  sizeBytes: number;
  createdAt: string | null;
}

/** A backup's summary (masked addresses until the password is given), or today's data beside it. */
export interface BackupSummary {
  appVersion?: string;
  schema?: string | null;
  backedUpAt?: string;
  counts?: Record<string, number>;
  mailboxEmails?: string[];
}

/** Restore step 1 (restore/metadata, copies/:name/stage). */
export interface RestoreStaged {
  uploadToken: string;
  expiresInSeconds: number;
  encrypted: boolean;
  passwordRequired: boolean;
  hint: string;
  sizeBytes: number;
  backup: BackupSummary;
  current: BackupSummary;
}

/** Restore step 2 (restore/preview). */
export interface RestoreChecked {
  restoreToken: string;
  expiresInSeconds: number;
  hint: string;
  backup: BackupSummary;
  tables: { name: string; rows: number }[];
  current: BackupSummary;
}

export interface WebhookTestResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  payloadPreview: unknown;
  event?: string;
}

export interface KnownIp {
  id: string;
  ipAddress: string;
  permanent: boolean;
  isCurrent: boolean;
  lastSeenAt: string | null;
  expiresAt: string | null;
}

export interface KnownIpList {
  knownIps: KnownIp[];
  currentIp: string | null;
}

/** A campaign's leads per verification status ("unverified" = never checked). */
export interface VerificationSummary {
  statuses: Record<string, number>;
  /** A check of this campaign's leads is queued or running. */
  running: boolean;
}

export interface VerifyLeadsResult {
  ok: boolean;
  message?: string;
  queued: number;
  /** Nothing new to check, but some leads were checked before: offer to check them again. */
  needsReverify: boolean;
  totalVerified: number;
}
