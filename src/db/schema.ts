import { sql } from 'drizzle-orm';
import { pgTable, text, integer, serial, jsonb, numeric, unique, boolean, index, uniqueIndex, primaryKey, check, timestamp, smallint, bigserial, bigint, type AnyPgColumn } from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id:            serial('id').primaryKey(),
  username:      text('username').notNull().unique(),
  passwordHash:  text('password_hash').notNull(),
  name:          text('name').notNull(),
  email:         text('email').notNull().unique(),
  teamsEmail:    text('teams_email'),
  role:          text('role').notNull(),
  team:          text('team'),
  jobTitle:      text('job_title'),
  memberCode:    text('member_code'),
  // Personnel info (all optional). Dates stored as 'YYYY-MM-DD' text to match
  // the rest of the schema's date handling. driveUrl = a Google Drive link to
  // the person's HR/personnel folder, surfaced as a clickable file icon.
  dateOfBirth:      text('date_of_birth'),
  location:         text('location'),
  startDate:        text('start_date'),
  endDate:          text('end_date'),
  endDateAutoRenew: boolean('end_date_auto_renew').notNull().default(false),
  driveUrl:         text('drive_url'),
  hourlyRateUsd: numeric('hourly_rate_usd', { precision: 10, scale: 2 }),
  // Weekly allotted hours — the per-user BASE for the overtime allowance/cap
  // (allowance = approvedHoursPerWeek + admin-approved grants). Default 15 keeps
  // every existing user identical to the old flat 15h cap.
  approvedHoursPerWeek: integer('approved_hours_per_week').notNull().default(15),
  // Daily work schedule in PHT ('HH:MM' 24h, both optional). The PST/PDT
  // equivalent is DERIVED on render (src/lib/schedule.ts), never stored, so it
  // always follows US daylight saving.
  schedulePhtStart: text('schedule_pht_start'),
  schedulePhtEnd:   text('schedule_pht_end'),
  // Per-user tool access (checkbox-driven). JSON array of GateableToolKey
  // strings, e.g. ["projects","attendance","recruiting"]. Admins bypass this
  // (always all). Seeded once from role+team via scripts/seed-tool-access.ts.
  toolAccess:    jsonb('tool_access').notNull().default(sql`'[]'::jsonb`),
  isActive:               integer('is_active').notNull().default(1),
  isOnboarding:           integer('is_onboarding').notNull().default(0),
  reminderEnabled:        integer('reminder_enabled').notNull().default(1),
  reminderIntervalMinutes: integer('reminder_interval_minutes').notNull().default(120),
  createdAt:              text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt:              text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  // When an admin last sent this user the Google sign-in "account setup" email
  // (ISO string; null = never). Drives the "Sent · <date>" badge in User Management.
  setupEmailSentAt:       text('setup_email_sent_at'),
  // Per-user notification email preferences. The in-app bell is always on; these
  // toggles gate EMAIL delivery only. `email` is the master switch; the rest are
  // per-event. Default: everything ON, so existing users keep getting emails.
  notificationPrefs:      jsonb('notification_prefs').notNull().default(sql`'{"email":true,"mentions":true,"dueToday":true,"approvals":true,"projectAdded":true,"taskAdded":true}'::jsonb`),
  // Admin toggle controlling whether this account may use/mint portal:read API keys.
  apiAccessEnabled:       boolean('api_access_enabled').notNull().default(true),
});

export const timesheets = pgTable('timesheets', {
  id:              serial('id').primaryKey(),
  userId:          integer('user_id').notNull(),
  clockedInAt:     text('clocked_in_at').notNull(),
  clockedOutAt:    text('clocked_out_at'),
  durationSeconds: integer('duration_seconds'),
  isOvertime:      integer('is_overtime').notNull().default(0),
  overtimeSeconds: integer('overtime_seconds'),
  overtimeConsentUntil: text('overtime_consent_until'),
  notes:           text('notes'),
  date:            text('date').notNull(),
  // Audit trail: who last admin-edited this session and when (null = never edited).
  editedBy:        integer('edited_by'),
  editedAt:        text('edited_at'),
  // Clock-in / clock-out telemetry (nullable; see drizzle/0027_clock_telemetry.sql).
  clockInIp:          text('clock_in_ip'),
  clockInCountry:     text('clock_in_country'),
  clockInRegion:      text('clock_in_region'),
  clockInCity:        text('clock_in_city'),
  clockInDeviceType:  text('clock_in_device_type'),
  clockInBrowser:     text('clock_in_browser'),
  clockInOs:          text('clock_in_os'),
  clockOutIp:         text('clock_out_ip'),
  clockOutCountry:    text('clock_out_country'),
  clockOutRegion:     text('clock_out_region'),
  clockOutCity:       text('clock_out_city'),
  clockOutDeviceType: text('clock_out_device_type'),
  clockOutBrowser:    text('clock_out_browser'),
  clockOutOs:         text('clock_out_os'),
  clockOutSource:     text('clock_out_source'),
  clockOutActorId:    integer('clock_out_actor_id').references(() => users.id, { onDelete: 'set null' }),
  createdAt:       text('created_at').default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('timesheets_user_idx').on(t.userId),
]);

// Overtime admin-approval queue. A contractor cut at the 15h weekly cap files a
// request; an admin approves it with a bounded grant (`grantedSeconds`, e.g. +2h)
// that RAISES that user's weekly allowance for `weekStart` (allowance = 15h base
// + the week's approved grants). `approvedUntil` is retained only as an audit
// record of when the grant was issued. Mirror of docs/migrations/add-overtime-requests.sql.
export const overtimeRequests = pgTable('overtime_requests', {
  id:            serial('id').primaryKey(),
  userId:        integer('user_id').notNull(),
  weekStart:     text('week_start').notNull(),
  status:        text('status').notNull().default('pending'), // pending | approved | denied
  reason:        text('reason'),
  requestedAt:   text('requested_at').default(sql`CURRENT_TIMESTAMP`),
  decidedBy:     integer('decided_by'),
  decidedAt:     text('decided_at'),
  approvedUntil: text('approved_until'),
  // Bounded overtime grant in seconds, added to this user's 15h weekly allowance
  // for `weekStart` while status='approved'. e.g. a +2h grant = 7200.
  grantedSeconds: integer('granted_seconds'),
}, (t) => [
  index('overtime_requests_user_idx').on(t.userId),
]);

// IC self-service time-edit requests. An IC asks to correct a clock-in/out
// session; the request enters 'pending' and never overwrites the timesheet
// until a lead (on the IC's team) or admin approves it. Approval applies the
// requested times to the timesheet and stamps timesheets.editedBy/editedAt.
export const timesheetEditRequests = pgTable('timesheet_edit_requests', {
  id:                serial('id').primaryKey(),
  userId:            integer('user_id').notNull(),         // the IC requesting
  timesheetId:       integer('timesheet_id'),              // session being corrected
  date:              text('date').notNull(),               // denormalized for display
  currentClockIn:    text('current_clock_in'),             // snapshot at request time
  currentClockOut:   text('current_clock_out'),
  requestedClockIn:  text('requested_clock_in'),           // null = leave unchanged
  requestedClockOut: text('requested_clock_out'),          // null = leave unchanged
  reason:            text('reason').notNull(),             // mandatory explanation
  documentPath:      text('document_path'),                // optional supporting file (Storage path)
  documentName:      text('document_name'),
  status:            text('status').notNull().default('pending'), // pending | approved | denied | cancelled
  requestedAt:       text('requested_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  decidedBy:         integer('decided_by'),
  decidedAt:         text('decided_at'),
  decisionComment:   text('decision_comment'),             // final decider's note (admin step, or the supervisor's rejection reason)
  // Two-step approval (drizzle/0017_two_step_time_approvals.sql): the main lead
  // decides first, then an admin. decided_by/decided_at/decision_comment above
  // record whoever closed the request.
  stage:                text('stage'),                       // supervisor | admin | done (null = admin step)
  supervisorId:         integer('supervisor_id').references(() => users.id, { onDelete: 'set null' }),
  supervisorDecision:   text('supervisor_decision'),         // approved | denied
  supervisorNote:       text('supervisor_note'),
  supervisorDocumentPath: text('supervisor_document_path'),
  supervisorDocumentName: text('supervisor_document_name'),
  supervisorDecidedAt:  text('supervisor_decided_at'),
  supervisorRemindedAt: text('supervisor_reminded_at'),
}, (t) => [
  index('timesheet_edit_requests_user_idx').on(t.userId),
  index('timesheet_edit_requests_timesheet_idx').on(t.timesheetId),
  index('timesheet_edit_requests_supervisor_idx').on(t.supervisorId),
  index('timesheet_edit_requests_status_stage_idx').on(t.status, t.stage),
]);

export const presencePings = pgTable('presence_pings', {
  id:              text('id').primaryKey(),
  fromUserId:      integer('from_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  fromName:        text('from_name').notNull(),
  fromRole:        text('from_role').notNull(),
  fromTeam:        text('from_team'),
  fromPhotoUrl:    text('from_photo_url'),
  toUserId:        integer('to_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  message:         text('message').notNull(),
  responseMessage: text('response_message'),
  status:          text('status').notNull().default('pending'),
  createdAt:       text('created_at').notNull(),
  deadlineAt:      text('deadline_at').notNull(),
  acknowledgedAt:  text('acknowledged_at'),
  missedAt:        text('missed_at'),
  updatedAt:       text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('presence_pings_from_created_idx').on(t.fromUserId, t.createdAt),
  index('presence_pings_to_created_idx').on(t.toUserId, t.createdAt),
  index('presence_pings_status_deadline_idx').on(t.status, t.deadlineAt),
]);

export const weeklyReports = pgTable('weekly_reports', {
  id:                serial('id').primaryKey(),
  userId:            integer('user_id').notNull(),
  weekStart:         text('week_start').notNull(),
  clientEngagements: text('client_engagements'),
  risks:             text('risks'),
  ideas:             text('ideas'),
  meetings:          text('meetings'),
  submittedAt:       text('submitted_at'),
  updatedAt:         text('updated_at').default(sql`CURRENT_TIMESTAMP`),
});

export const candidates = pgTable('candidates', {
  id:             serial('id').primaryKey(),
  fullName:       text('full_name').notNull(),
  email:          text('email'),
  phone:          text('phone'),
  position:       text('position'),
  positionId:     integer('position_id'),
  source:         text('source'),
  status:         text('status').notNull().default('applied'),
  rating:         integer('rating'),
  notes:          text('notes'),
  linkedinUrl:    text('linkedin_url'),
  resumeUrl:      text('resume_url'),
  // Resume-parsed fields (populated by n8n + Claude)
  location:       text('location'),
  website:        text('website'),
  summary:        text('summary'),
  skills:         jsonb('skills'),
  experience:     jsonb('experience'),
  education:      jsonb('education'),
  certifications: jsonb('certifications'),
  languages:      jsonb('languages'),
  parsedAt:       text('parsed_at'),
  assignedTo:     integer('assigned_to'),
  // Who added this candidate (users.id). null = self-applied via public /apply.
  createdBy:         integer('created_by'),
  // Public application reference code (shown in the Talent showcase).
  applicationCode:   text('application_code'),
  // Last ATS comms email sent to this candidate (n8n).
  lastEmailTemplate: text('last_email_template'),
  lastEmailSentAt:   text('last_email_sent_at'),
  // When TRUE, this candidate is shown on the public Talent showcase at
  // romega-solutions.com/talent. Default FALSE — requires explicit
  // recruiter publishing.
  isPublicTalent: boolean('is_public_talent').notNull().default(false),
  // GDPR consent gate for public Talent Pool publishing. is_public_talent can
  // only become TRUE once consent_status = 'agreed'. Consent is obtained via an
  // n8n email whose one-click link records agreement (token + ip + timestamp);
  // an HR manual-override path sets method='manual'. See
  // docs/migrations/add-candidates-talent-consent.sql + docs/N8N_TALENT_CONSENT.md.
  consentStatus:      text('consent_status').notNull().default('none'), // none | requested | agreed | revoked
  consentToken:       text('consent_token'),
  consentRequestedAt: text('consent_requested_at'),
  consentAgreedAt:    text('consent_agreed_at'),
  consentAgreedIp:    text('consent_agreed_ip'),
  consentMethod:      text('consent_method'), // link | manual
  createdAt:      text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt:      text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('candidates_assigned_to_idx').on(t.assignedTo),
  index('candidates_created_by_idx').on(t.createdBy),
  index('candidates_status_idx').on(t.status),
]);

// Open roles. Created outside drizzle-kit (docs/migrations/add-ats-history-and-positions.sql
// and extend-positions-fields.sql). `slug` is the stable public apply key
// (drizzle/0014_positions_slug.sql). Title edits must not rewrite it.
export const positions = pgTable('positions', {
  id:             serial('id').primaryKey(),
  jobTitle:       text('job_title').notNull(),
  // Legacy free-text client. Unused by the app; left in place by the extend migration.
  client:         text('client'),
  location:       text('location'),
  jobDescription: text('job_description'),
  isOpen:         boolean('is_open').notNull().default(true),
  createdBy:      integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt:      timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  updatedAt:      timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  placementType:  text('placement_type').notNull().default('internal'),
  compensation:   text('compensation'),
  // 'full_time' | 'part_time' | 'contractual' | 'internship' (src/lib/employment-types.ts),
  // enforced by positions_employment_type_check (drizzle/0019).
  employmentType: text('employment_type').notNull().default('full_time'),
  openings:       integer('openings').notNull().default(1),
  // Nullable until 0014_positions_slug.sql is applied. Unique when present.
  slug:           text('slug'),
}, (t) => [
  index('positions_open_idx').on(t.isOpen),
  index('positions_created_by_idx').on(t.createdBy),
  uniqueIndex('positions_slug_unique_idx').on(t.slug),
  check('positions_employment_type_check', sql`${t.employmentType} IN ('full_time', 'part_time', 'contractual', 'internship')`),
]);

// Generic request + raw-submission store for candidate-facing pre-employment
// forms. Each request carries a hashed, expiring, single-use capability token;
// future forms use a new formKey instead of adding columns to candidates.
export const candidatePreEmploymentRequests = pgTable('candidate_pre_employment_requests', {
  id:                   serial('id').primaryKey(),
  candidateId:          integer('candidate_id').notNull().references(() => candidates.id, { onDelete: 'cascade' }),
  formKey:              text('form_key').notNull(),
  tokenHash:            text('token_hash').notNull().unique(),
  createdBy:            integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  sentAt:               text('sent_at').notNull(),
  expiresAt:            text('expires_at').notNull(),
  submittedAt:          text('submitted_at'),
  invalidatedAt:        text('invalidated_at'),
  provider:             text('provider'),
  providerSubmissionId: text('provider_submission_id'),
  lastReminderSentAt:   text('last_reminder_sent_at'),
  createdAt:            text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('candidate_pre_employment_requests_candidate_form_idx').on(t.candidateId, t.formKey, t.createdAt),
]);

export const candidatePreEmploymentSubmissions = pgTable('candidate_pre_employment_submissions', {
  id:                   serial('id').primaryKey(),
  requestId:            integer('request_id').notNull().references(() => candidatePreEmploymentRequests.id, { onDelete: 'cascade' }),
  candidateId:          integer('candidate_id').notNull().references(() => candidates.id, { onDelete: 'cascade' }),
  formKey:              text('form_key').notNull(),
  provider:             text('provider').notNull(),
  providerSubmissionId: text('provider_submission_id').notNull(),
  submittedAt:          text('submitted_at').notNull(),
  payload:              jsonb('payload').notNull(),
  receivedAt:           text('received_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  unique('candidate_pre_employment_submissions_provider_id_unique').on(t.provider, t.providerSubmissionId),
  index('candidate_pre_employment_submissions_candidate_idx').on(t.candidateId, t.formKey, t.submittedAt),
]);

// Recruitment-owned operational records derived from a background-check form.
// Legacy onboarder_references remain untouched for historical onboarding rows.
export const candidateReferences = pgTable('candidate_references', {
  id:               serial('id').primaryKey(),
  candidateId:      integer('candidate_id').notNull().references(() => candidates.id, { onDelete: 'cascade' }),
  submissionId:     integer('submission_id').notNull().references(() => candidatePreEmploymentSubmissions.id, { onDelete: 'cascade' }),
  referenceNumber:  integer('reference_number').notNull(),
  refereeName:      text('referee_name').notNull(),
  refereeEmail:     text('referee_email').notNull(),
  refereePhone:     text('referee_phone'),
  refereeCompany:   text('referee_company'),
  refereeJobTitle:  text('referee_job_title'),
  relationship:     text('relationship'),
  bestTimeToCall:   text('best_time_to_call'),
  requestSentAt:    text('request_sent_at'),
  respondedAt:      text('responded_at'),
  outcome:          text('outcome'),
  lastReminderSentAt: text('last_reminder_sent_at'),
  createdAt:        text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  unique('candidate_references_submission_number_unique').on(t.submissionId, t.referenceNumber),
  index('candidate_references_candidate_idx').on(t.candidateId, t.createdAt),
]);

// Referees receive their own capability links. Their answers must never reuse
// the candidate-facing Background Check token.
export const candidateReferenceFormRequests = pgTable('candidate_reference_form_requests', {
  id:                   serial('id').primaryKey(),
  referenceId:          integer('reference_id').notNull().references(() => candidateReferences.id, { onDelete: 'cascade' }),
  tokenHash:            text('token_hash').notNull().unique(),
  sentAt:               text('sent_at').notNull(),
  expiresAt:            text('expires_at').notNull(),
  submittedAt:          text('submitted_at'),
  invalidatedAt:        text('invalidated_at'),
  provider:             text('provider'),
  providerSubmissionId: text('provider_submission_id'),
  createdAt:            text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('candidate_reference_form_requests_reference_idx').on(t.referenceId, t.createdAt),
]);

export const candidateReferenceFormSubmissions = pgTable('candidate_reference_form_submissions', {
  id:                   serial('id').primaryKey(),
  requestId:            integer('request_id').notNull().references(() => candidateReferenceFormRequests.id, { onDelete: 'cascade' }),
  referenceId:          integer('reference_id').notNull().references(() => candidateReferences.id, { onDelete: 'cascade' }),
  provider:             text('provider').notNull(),
  providerSubmissionId: text('provider_submission_id').notNull(),
  submittedAt:          text('submitted_at').notNull(),
  payload:              jsonb('payload').notNull(),
  receivedAt:           text('received_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  unique('candidate_reference_form_submissions_provider_id_unique').on(t.provider, t.providerSubmissionId),
]);

// Previous-employer contacts and their separate, one-time verification forms.
export const candidateEmploymentVerifications = pgTable('candidate_employment_verifications', {
  id:                 serial('id').primaryKey(),
  candidateId:        integer('candidate_id').notNull().references(() => candidates.id, { onDelete: 'cascade' }),
  submissionId:       integer('submission_id').notNull().references(() => candidatePreEmploymentSubmissions.id, { onDelete: 'cascade' }),
  verificationNumber: integer('verification_number').notNull(),
  company:            text('company').notNull(),
  hrContactName:      text('hr_contact_name'),
  hrEmail:            text('hr_email').notNull(),
  hrPhone:            text('hr_phone'),
  bestTimeToCall:     text('best_time_to_call'),
  requestSentAt:      text('request_sent_at'),
  respondedAt:        text('responded_at'),
  outcome:            text('outcome'),
  lastReminderSentAt: text('last_reminder_sent_at'),
  createdAt:          text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  unique('candidate_employment_verifications_submission_number_unique').on(t.submissionId, t.verificationNumber),
  index('candidate_employment_verifications_candidate_idx').on(t.candidateId, t.createdAt),
]);

export const candidateEmploymentVerificationFormRequests = pgTable('candidate_employment_verification_form_requests', {
  id:                   serial('id').primaryKey(),
  verificationId:       integer('verification_id').notNull().references(() => candidateEmploymentVerifications.id, { onDelete: 'cascade' }),
  tokenHash:            text('token_hash').notNull().unique(),
  sentAt:               text('sent_at').notNull(),
  expiresAt:            text('expires_at').notNull(),
  submittedAt:          text('submitted_at'),
  invalidatedAt:        text('invalidated_at'),
  provider:             text('provider'),
  providerSubmissionId: text('provider_submission_id'),
  createdAt:            text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('candidate_employment_verification_requests_idx').on(t.verificationId, t.createdAt),
]);

export const candidateEmploymentVerificationFormSubmissions = pgTable('candidate_employment_verification_form_submissions', {
  id:                   serial('id').primaryKey(),
  requestId:            integer('request_id').notNull().references(() => candidateEmploymentVerificationFormRequests.id, { onDelete: 'cascade' }),
  verificationId:       integer('verification_id').notNull().references(() => candidateEmploymentVerifications.id, { onDelete: 'cascade' }),
  provider:             text('provider').notNull(),
  providerSubmissionId: text('provider_submission_id').notNull(),
  submittedAt:          text('submitted_at').notNull(),
  payload:              jsonb('payload').notNull(),
  receivedAt:           text('received_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  unique('candidate_employment_verification_form_submissions_provider_id_unique').on(t.provider, t.providerSubmissionId),
]);

// Four-document pre-employment package. The files live in the private
// candidate-pre-employment-docs bucket; this table stores their metadata.
export const candidatePreEmploymentDocuments = pgTable('candidate_pre_employment_documents', {
  id:          serial('id').primaryKey(),
  candidateId: integer('candidate_id').notNull().references(() => candidates.id, { onDelete: 'cascade' }),
  kind:        text('kind').notNull(), // sow | job_description | ai_policy | nda
  fileName:    text('file_name').notNull(),
  storagePath: text('storage_path').notNull(),
  signedUrl:   text('signed_url').notNull(),
  mimeType:    text('mime_type').notNull(),
  sizeBytes:   integer('size_bytes').notNull(),
  uploadedBy:  integer('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
  uploadedAt:  text('uploaded_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  sentAt:      text('sent_at'),
  signedAt:    text('signed_at'),
  lastReminderSentAt: text('last_reminder_sent_at'),
}, (t) => [
  unique('candidate_pre_employment_documents_candidate_kind_unique').on(t.candidateId, t.kind),
]);

export const leads = pgTable('leads', {
  id:         serial('id').primaryKey(),
  name:       text('name').notNull(),
  email:      text('email'),
  company:    text('company'),
  stage:      text('stage').notNull().default('new'),
  value:      integer('value').notNull().default(0),
  notes:      text('notes'),
  assignedTo: integer('assigned_to'),
  createdAt:  text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt:  text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('leads_assigned_to_idx').on(t.assignedTo),
  index('leads_stage_idx').on(t.stage),
]);

export const briefings = pgTable('briefings', {
  id:          serial('id').primaryKey(),
  date:        text('date').notNull().unique(),
  stats:       jsonb('stats').notNull(),
  narrative:   text('narrative'),
  model:       text('model'),
  tokensIn:    integer('tokens_in'),
  tokensOut:   integer('tokens_out'),
  generatedAt: text('generated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  generatedBy: integer('generated_by'),
});

export const statusDrafts = pgTable('status_drafts', {
  id:          serial('id').primaryKey(),
  weekStart:   text('week_start').notNull().unique(),
  stats:       jsonb('stats').notNull(),
  draft:       text('draft'),
  model:       text('model'),
  tokensIn:    integer('tokens_in'),
  tokensOut:   integer('tokens_out'),
  generatedAt: text('generated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  generatedBy: integer('generated_by'),
});

export const contentDrafts = pgTable('content_drafts', {
  id:           serial('id').primaryKey(),
  sourceTitle:  text('source_title').notNull(),
  sourceType:   text('source_type').notNull(),
  sourceContent:text('source_content').notNull(),
  outputs:      jsonb('outputs').notNull(),
  model:        text('model'),
  tokensIn:     integer('tokens_in'),
  tokensOut:    integer('tokens_out'),
  createdAt:    text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  createdBy:    integer('created_by'),
});

export const attendance = pgTable('attendance', {
  id:              serial('id').primaryKey(),
  userId:          integer('user_id').notNull(),
  weekStart:       text('week_start').notNull(),
  mondayStatus:    text('monday_status'),
  tuesdayStatus:   text('tuesday_status'),
  wednesdayStatus: text('wednesday_status'),
  thursdayStatus:  text('thursday_status'),
  fridayStatus:    text('friday_status'),
  saturdayStatus:  text('saturday_status'),
  sundayStatus:    text('sunday_status'),
  notes:           text('notes'),
  submittedAt:     text('submitted_at'),
  // Audit trail: who last admin-edited this week's attendance and when (null = never edited).
  editedBy:        integer('edited_by'),
  editedAt:        text('edited_at'),
  createdAt:       text('created_at').default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('attendance_user_idx').on(t.userId),
]);

export const projects = pgTable('projects', {
  id:          serial('id').primaryKey(),
  identifier:  text('identifier').notNull().unique(),
  name:        text('name').notNull(),
  // Readable URL key (/projects/{slug}). Set once at create; not rewritten on rename.
  // Added by drizzle/0015_projects_slug.sql (nullable) and 0016 (NOT NULL).
  slug:        text('slug').unique(),
  description: text('description'),
  team:        text('team'),
  network:     integer('network').notNull().default(2),
  nextSequence: integer('next_sequence').notNull().default(1),
  archived:    integer('archived').notNull().default(0),
  // When the project was archived (ISO string; null = never/active). Powers the
  // "Project Activity" footprint (created_at + archived_at) and the Archived tab.
  archivedAt:  text('archived_at'),
  autoArchiveDoneDays: integer('auto_archive_done_days').default(30), // null/0 = off; days a Done task waits before auto-archiving
  createdAt:   text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt:   text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const projectStates = pgTable('project_states', {
  id:        serial('id').primaryKey(),
  projectId: integer('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name:      text('name').notNull(),
  group:     text('group').notNull(), // backlog|unstarted|started|completed|cancelled
  color:     text('color').notNull().default('#6b7280'),
  sequence:  integer('sequence').notNull().default(0),
  isDefault: boolean('is_default').notNull().default(false), // seeded column — can't be deleted
});

export const cycles = pgTable('cycles', {
  id:        serial('id').primaryKey(),
  projectId: integer('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name:      text('name').notNull(),
  startDate: text('start_date').notNull(),
  endDate:   text('end_date').notNull(),
  archived:  integer('archived').notNull().default(0),
  createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const workItems = pgTable('work_items', {
  id:           serial('id').primaryKey(),
  projectId:    integer('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  sequenceId:   integer('sequence_id').notNull(),
  name:         text('name').notNull(),
  description:  text('description'),
  priority:     text('priority').notNull().default('none'),
  stateId:      integer('state_id').references(() => projectStates.id, { onDelete: 'set null' }),
  cycleId:      integer('cycle_id').references(() => cycles.id, { onDelete: 'set null' }),
  parentId:     integer('parent_id'),   // self-FK; declared raw to avoid forward-ref dance
  targetDate:   text('target_date'),
  completedAt:  text('completed_at'),
  archived:     integer('archived').notNull().default(0),
  archivedAt:   text('archived_at'),   // set when archived, cleared on restore; sorts the Archive view
  createdBy:    integer('created_by'),
  createdAt:    text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt:    text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  unique('work_items_project_seq_unique').on(t.projectId, t.sequenceId),
  index('work_items_state_idx').on(t.stateId),
  index('work_items_cycle_idx').on(t.cycleId),
]);

export const workItemAssignees = pgTable('work_item_assignees', {
  id:         serial('id').primaryKey(),
  workItemId: integer('work_item_id').notNull().references(() => workItems.id, { onDelete: 'cascade' }),
  userId:     integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
}, (t) => [
  index('work_item_assignees_work_item_idx').on(t.workItemId),
  index('work_item_assignees_user_idx').on(t.userId),
]);

export const workItemComments = pgTable('work_item_comments', {
  id:         serial('id').primaryKey(),
  workItemId: integer('work_item_id').notNull().references(() => workItems.id, { onDelete: 'cascade' }),
  authorId:   integer('author_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  // Thread root this comment replies to (null = top-level). One level deep, like
  // Slack/Google Chat threads. Self-FK (ON DELETE CASCADE) lives in the SQL migration.
  parentId:   integer('parent_id'),
  body:       text('body').notNull(),
  createdAt:  text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt:  text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  // Audit trail: edits and (soft) deletes are shown in the task timeline as
  // "Edited by X on …" / "Deleted by X on …". A deleted comment keeps its row
  // but its body is never served again.
  editedAt:   text('edited_at'),
  editedBy:   integer('edited_by').references(() => users.id, { onDelete: 'set null' }),
  deletedAt:  text('deleted_at'),
  deletedBy:  integer('deleted_by').references(() => users.id, { onDelete: 'set null' }),
}, (t) => [
  index('work_item_comments_work_item_idx').on(t.workItemId),
  index('work_item_comments_parent_idx').on(t.parentId),
]);

// "Related links" on a task — a titled URL (docs, PRs, designs, …). Adding or
// removing one is logged to work_item_activity as link_added / link_removed.
export const workItemLinks = pgTable('work_item_links', {
  id:         serial('id').primaryKey(),
  workItemId: integer('work_item_id').notNull().references(() => workItems.id, { onDelete: 'cascade' }),
  title:      text('title').notNull(),
  url:        text('url').notNull(),
  createdBy:  integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt:  text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('work_item_links_work_item_idx').on(t.workItemId),
]);

export const projectComments = pgTable('project_comments', {
  id:         serial('id').primaryKey(),
  projectId:  integer('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  authorId:   integer('author_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  body:       text('body').notNull(),
  createdAt:  text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt:  text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('project_comments_project_idx').on(t.projectId),
]);

export const labels = pgTable('labels', {
  id:        serial('id').primaryKey(),
  projectId: integer('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  name:      text('name').notNull(),
  color:     text('color').notNull().default('#6b7280'),
}, (t) => [
  unique('labels_project_name_unique').on(t.projectId, t.name),
]);

export const workItemLabels = pgTable('work_item_labels', {
  id:         serial('id').primaryKey(),
  workItemId: integer('work_item_id').notNull().references(() => workItems.id, { onDelete: 'cascade' }),
  labelId:    integer('label_id').notNull().references(() => labels.id, { onDelete: 'cascade' }),
}, (t) => [
  unique('work_item_labels_unique').on(t.workItemId, t.labelId),
]);

export const projectMembers = pgTable('project_members', {
  id:        serial('id').primaryKey(),
  projectId: integer('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId:    integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  role:      text('role').notNull().default('member'), // 'lead' | 'member' | 'viewer'
  createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  unique('project_members_unique').on(t.projectId, t.userId),
  index('project_members_user_idx').on(t.userId),
]);

export const workItemActivity = pgTable('work_item_activity', {
  id:         serial('id').primaryKey(),
  workItemId: integer('work_item_id').notNull().references(() => workItems.id, { onDelete: 'cascade' }),
  actorId:    integer('actor_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  action:     text('action').notNull(), // created | edited | state_changed | assigned | unassigned | commented | archived | restored | link_added | link_removed
  fromValue:  text('from_value'),
  toValue:    text('to_value'),
  createdAt:  text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('work_item_activity_work_item_idx').on(t.workItemId),
]);

export const savedViews = pgTable('saved_views', {
  id:        serial('id').primaryKey(),
  userId:    integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  projectId: integer('project_id').references(() => projects.id, { onDelete: 'cascade' }),
  name:      text('name').notNull(),
  filters:   jsonb('filters').notNull(),
  createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('saved_views_user_idx').on(t.userId),
  index('saved_views_project_idx').on(t.projectId),
]);

// ─── LMS ──────────────────────────────────────────────────────────────────
// Learning Management System — see docs/LMS_BUILD_PLAN.md.
// Three audiences: Foundation (everyone), Department (matched by users.team),
// Intern (matched by normalized role). Auto-assigned by selectors in
// src/lib/lms.ts; lms_course_assignments only stores per-user overrides
// (mainly due dates). Phase 1 ships the first three tables and the
// soft-enforcement path; Phases 2 and 3 fill in quizzes, certificates,
// assignments, comments, and the hard-enforcement gate.

export const lmsCourses = pgTable('lms_courses', {
  id:             serial('id').primaryKey(),
  title:          text('title').notNull(),
  description:    text('description'),
  scope:          text('scope').notNull(),                    // 'foundation' | 'department' | 'intern'
  department:     text('department'),                          // required when scope='department'
  coverImageUrl:  text('cover_image_url'),
  isPublished:    integer('is_published').notNull().default(0),
  enforcement:    text('enforcement').notNull().default('soft'), // 'soft' | 'hard'
  sortOrder:      integer('sort_order').notNull().default(0),
  createdBy:      integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt:      text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt:      text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const lmsLessons = pgTable('lms_lessons', {
  id:                   serial('id').primaryKey(),
  courseId:             integer('course_id').notNull().references(() => lmsCourses.id, { onDelete: 'cascade' }),
  title:                text('title').notNull(),
  lessonType:           text('lesson_type').notNull().default('text'), // 'text' | 'video' | 'mixed'
  bodyMd:               text('body_md'),
  videoSource:          text('video_source'),                          // 'youtube' | 'upload' | null
  videoUrl:             text('video_url'),                             // YouTube URL or storage path
  videoDurationSeconds: integer('video_duration_seconds'),
  sortOrder:            integer('sort_order').notNull().default(0),
  createdAt:            text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt:            text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('lms_lessons_course_idx').on(t.courseId),
]);

export const lmsLessonCompletions = pgTable('lms_lesson_completions', {
  id:          serial('id').primaryKey(),
  userId:      integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  lessonId:    integer('lesson_id').notNull().references(() => lmsLessons.id, { onDelete: 'cascade' }),
  completedAt: text('completed_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  unique('lms_lesson_completions_user_lesson_unique').on(t.userId, t.lessonId),
  index('lms_lesson_completions_lesson_idx').on(t.lessonId),
]);

// Phase 2 — quizzes & certificates (schema ready; UI lands in a follow-up commit on this branch)

export const lmsQuizzes = pgTable('lms_quizzes', {
  id:          serial('id').primaryKey(),
  lessonId:    integer('lesson_id').notNull().unique().references(() => lmsLessons.id, { onDelete: 'cascade' }),
  passScore:   integer('pass_score').notNull().default(70),
  maxAttempts: integer('max_attempts'),
  createdAt:   text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedAt:   text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
});

export const lmsQuizQuestions = pgTable('lms_quiz_questions', {
  id:           serial('id').primaryKey(),
  quizId:       integer('quiz_id').notNull().references(() => lmsQuizzes.id, { onDelete: 'cascade' }),
  prompt:       text('prompt').notNull(),
  questionType: text('question_type').notNull(),     // 'multiple_choice' | 'true_false'
  choices:      jsonb('choices').notNull(),          // [{key:'a', text:'…'}, …]
  correctKeys:  jsonb('correct_keys').notNull(),     // ['a', 'b']
  sortOrder:    integer('sort_order').notNull().default(0),
});

export const lmsQuizAttempts = pgTable('lms_quiz_attempts', {
  id:          serial('id').primaryKey(),
  userId:      integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  quizId:      integer('quiz_id').notNull().references(() => lmsQuizzes.id, { onDelete: 'cascade' }),
  answers:     jsonb('answers').notNull(),           // { [questionId]: [chosenKeys] }
  score:       integer('score').notNull(),
  passed:      integer('passed').notNull(),
  startedAt:   text('started_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  submittedAt: text('submitted_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('lms_quiz_attempts_user_idx').on(t.userId),
  index('lms_quiz_attempts_quiz_idx').on(t.quizId),
]);

export const lmsCertificates = pgTable('lms_certificates', {
  id:        serial('id').primaryKey(),
  userId:    integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  courseId:  integer('course_id').notNull().references(() => lmsCourses.id, { onDelete: 'cascade' }),
  issuedAt:  text('issued_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  pdfPath:   text('pdf_path'),
  serial:    text('serial').notNull().unique(),
}, (t) => [
  unique('lms_certificates_user_course_unique').on(t.userId, t.courseId),
]);

// Phase 3 — assignments & discussion (schema ready; UI lands in a follow-up commit on this branch)

export const lmsCourseAssignments = pgTable('lms_course_assignments', {
  id:             serial('id').primaryKey(),
  userId:         integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  courseId:       integer('course_id').notNull().references(() => lmsCourses.id, { onDelete: 'cascade' }),
  dueAt:          text('due_at'),
  assignedBy:     integer('assigned_by').references(() => users.id, { onDelete: 'set null' }),
  assignedAt:     text('assigned_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  lastRemindedAt: text('last_reminded_at'),
}, (t) => [
  unique('lms_course_assignments_user_course_unique').on(t.userId, t.courseId),
  index('lms_course_assignments_course_idx').on(t.courseId),
]);

export const lmsLessonComments = pgTable('lms_lesson_comments', {
  id:        serial('id').primaryKey(),
  lessonId:  integer('lesson_id').notNull().references(() => lmsLessons.id, { onDelete: 'cascade' }),
  userId:    integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  body:      text('body').notNull(),
  parentId:  integer('parent_id'),                            // self-FK; raw to avoid forward-ref
  pinned:    integer('pinned').notNull().default(0),
  deletedAt: text('deleted_at'),
  createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('lms_lesson_comments_lesson_idx').on(t.lessonId),
  index('lms_lesson_comments_user_idx').on(t.userId),
]);

// Admin-action audit trail. Records who did what to whom (user create / role
// change / (de)activate). Best-effort writes (see src/lib/audit.ts); also a
// source in the admin activity feed. Tables are owned by the Drizzle baseline
// (drizzle/0000_baseline.sql) — this schema.ts definition is the source of truth.
export const auditLog = pgTable('audit_log', {
  id:           serial('id').primaryKey(),
  actorId:      integer('actor_id').notNull(),
  action:       text('action').notNull(),
  targetUserId: integer('target_user_id'),
  details:      jsonb('details'),
  createdAt:    text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('audit_log_created_idx').on(t.createdAt),
  index('audit_log_actor_idx').on(t.actorId),
]);

// Fixed-window API rate limiter. One row per (key, window_start); count is
// incremented atomically. See src/lib/rate-limit.ts.
export const rateLimits = pgTable('rate_limits', {
  key:         text('key').notNull(),
  windowStart: text('window_start').notNull(),
  count:       integer('count').notNull().default(0),
}, (t) => [
  primaryKey({ columns: [t.key, t.windowStart] }),
]);

// In-app notifications surfaced by the dashboard bell. Produced by @mentions in
// task comments, project-member adds, and the daily "task due tomorrow" cron;
// consumed by GET /api/notifications. See src/lib/notifications.ts.
export const notifications = pgTable('notifications', {
  id:        serial('id').primaryKey(),
  userId:    integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }), // recipient
  actorId:   integer('actor_id').references(() => users.id, { onDelete: 'set null' }),         // who caused it
  type:      text('type').notNull(),   // 'project_added' | 'mentioned' | 'task_due'
  title:     text('title').notNull(),
  body:      text('body'),
  link:      text('link'),             // in-app path to navigate to on click
  isRead:    integer('is_read').notNull().default(0),
  createdAt: text('created_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('notifications_user_idx').on(t.userId, t.isRead, t.createdAt),
]);

// Editable transactional email templates — one row per `key`. v1 has a single
// row, key='account_setup' (the Google sign-in invite an admin sends from User
// Management). The app owns + resolves these templates; n8n is just the sender.
// See src/lib/email-templates.ts. Created by drizzle/0008_email_templates.sql.
export const emailTemplates = pgTable('email_templates', {
  key:       text('key').primaryKey(),
  subject:   text('subject').notNull(),
  body:      text('body').notNull(),
  updatedAt: text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
  updatedBy: integer('updated_by'),
});

// ── People: departments + reporting lines ─────────────────────────────────
// The portal is the source of truth for who reports to whom. `users` is left
// untouched: a person's department stays in `users.team` (labelled
// "Department" in the UI) and everything else hangs off `users.id` here.
// Created by drizzle/0013_departments_reporting_lines.sql.

// Department list + display info. `name` matches the values in `users.team`.
export const departments = pgTable('departments', {
  id:           serial('id').primaryKey(),
  name:         text('name').notNull().unique(),
  color:        text('color'),
  displayOrder: integer('display_order').notNull().default(0),
}).enableRLS();

// One row per user. No row / null reports_to_user_id = reports to the founder
// (Robbie Galoso) by default. photo_path is an object key in the public
// `user-photos` storage bucket.
export const userReporting = pgTable('user_reporting', {
  userId:          integer('user_id').primaryKey().references(() => users.id, { onDelete: 'cascade' }),
  reportsToUserId: integer('reports_to_user_id').references(() => users.id, { onDelete: 'set null' }),
  photoPath:       text('photo_path'),
  displayOrder:    integer('display_order').notNull().default(0),
  isHidden:        boolean('is_hidden').notNull().default(false),
  updatedAt:       text('updated_at').notNull().default(sql`CURRENT_TIMESTAMP`),
}, (t) => [
  index('user_reporting_reports_to_idx').on(t.reportsToUserId),
  check('user_reporting_not_self', sql`${t.reportsToUserId} IS NULL OR ${t.reportsToUserId} <> ${t.userId}`),
]).enableRLS();

// Secondary ("also reports to") leads — any number per user.
export const userSecondaryLeads = pgTable('user_secondary_leads', {
  userId:              integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  alsoReportsToUserId: integer('also_reports_to_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
}, (t) => [
  primaryKey({ columns: [t.userId, t.alsoReportsToUserId] }),
  index('user_secondary_leads_also_reports_to_idx').on(t.alsoReportsToUserId),
  check('user_secondary_leads_not_self', sql`${t.userId} <> ${t.alsoReportsToUserId}`),
]).enableRLS();

// SOW end-date alert log (drizzle/0018_sow_end_reminders.sql). One row per
// (user, end_date, milestone): the unique key is the dedupe, and a changed
// end_date starts a fresh schedule. status: pending → sent | failed, or
// skipped (an older milestone superseded by a newer one on the same run).
export const sowEndReminders = pgTable('sow_end_reminders', {
  id:            serial('id').primaryKey(),
  userId:        integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  endDate:       text('end_date').notNull(),
  milestoneDays: smallint('milestone_days').notNull(),
  sentAt:        timestamp('sent_at', { withTimezone: true, mode: 'string' }),
  status:        text('status').notNull().default('pending'),
  error:         text('error'),
  createdAt:     timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, (t) => [
  unique('sow_end_reminders_user_end_milestone_key').on(t.userId, t.endDate, t.milestoneDays),
  check('sow_end_reminders_milestone_check', sql`${t.milestoneDays} IN (75, 60, 45)`),
  check('sow_end_reminders_status_check', sql`${t.status} IN ('pending', 'sent', 'failed', 'skipped')`),
]).enableRLS();


// Server-only credential metadata. Canonical SQL also enables RLS and role ACLs.
export const apiKeys = pgTable('api_keys', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  label: text('label').notNull(),
  keyPrefix: text('key_prefix').notNull().unique(),
  keyHash: text('key_hash').notNull(),
  scopes: text('scopes').array().notNull().default(sql`ARRAY['tasks:read']::text[]`),
  projectIds: integer('project_ids').array().notNull().default(sql`'{}'`),
  rateReadPerMin: integer('rate_read_per_min').notNull().default(120),
  rateWritePerMin: integer('rate_write_per_min').notNull().default(30),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull().default(sql`now() + interval '90 days'`),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedBy: integer('revoked_by').references(() => users.id, { onDelete: 'set null' }),
  revokeReason: text('revoke_reason'),
  rotatedFromId: bigint('rotated_from_id', { mode: 'number' }).references((): AnyPgColumn => apiKeys.id, { onDelete: 'set null' }),
  userId: integer('user_id').references(() => users.id, { onDelete: 'cascade' }),
  allowedIps: text('allowed_ips').array().notNull().default(sql`'{}'::text[]`),
  allowedDomains: text('allowed_domains').array().notNull().default(sql`'{}'::text[]`),
  rotationMode: text('rotation_mode'),
  expiryRemindedAt: timestamp('expiry_reminded_at', { withTimezone: true }),
}, t => [
  index('api_keys_user_created_idx').on(t.userId, t.createdAt.desc()),
  check('api_keys_label_check', sql`length(${t.label}) BETWEEN 1 AND 200`),
  check('api_keys_key_prefix_check', sql`${t.keyPrefix} ~ '^[A-Za-z0-9_-]{8}$'`),
  check('api_keys_key_hash_check', sql`${t.keyHash} ~ '^[a-f0-9]{64}$'`),
  check('api_keys_scopes_check', sql`${t.scopes} = ARRAY['tasks:read']::text[] OR (array_position(${t.scopes}, NULL) IS NULL AND coalesce(array_ndims(${t.scopes}), 1) = 1 AND cardinality(${t.scopes}) BETWEEN 1 AND 4 AND ${t.scopes} <@ ARRAY['portal:read', 'portal:create', 'portal:update', 'portal:delete']::text[])`),
  check('api_keys_project_ids_check', sql`array_position(${t.projectIds}, NULL) IS NULL AND coalesce(array_ndims(${t.projectIds}), 1) = 1 AND 0 < ALL(${t.projectIds})`),
  check('api_keys_mode_binding_check', sql`(${t.scopes} = ARRAY['tasks:read']::text[] AND ${t.userId} IS NULL AND cardinality(${t.projectIds}) > 0) OR (${t.scopes} <@ ARRAY['portal:read', 'portal:create', 'portal:update', 'portal:delete']::text[] AND cardinality(${t.scopes}) >= 1 AND ${t.userId} IS NOT NULL)`),
  check('api_keys_rate_read_per_min_check', sql`${t.rateReadPerMin} > 0`),
  check('api_keys_rate_write_per_min_check', sql`${t.rateWritePerMin} > 0`),
  check('api_keys_allowed_ips_check', sql`array_position(${t.allowedIps}, NULL) IS NULL AND coalesce(array_ndims(${t.allowedIps}), 1) = 1 AND cardinality(${t.allowedIps}) <= 50`),
  check('api_keys_allowed_domains_check', sql`array_position(${t.allowedDomains}, NULL) IS NULL AND coalesce(array_ndims(${t.allowedDomains}), 1) = 1 AND cardinality(${t.allowedDomains}) <= 50`),
  check('api_keys_rotation_mode_check', sql`${t.rotationMode} IS NULL OR ${t.rotationMode} IN ('graceful', 'instant')`),
]).enableRLS();
export const apiAuditLog = pgTable('api_audit_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  keyId: bigint('key_id', { mode: 'number' }).references(() => apiKeys.id, { onDelete: 'set null' }),
  userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
  keyPrefix: text('key_prefix'), botLabel: text('bot_label'),
  keyScopes: text('key_scopes').array(),
  requestId: text('request_id').notNull(), method: text('method').notNull(), route: text('route').notNull(),
  taskId: integer('task_id'), status: smallint('status').notNull(), errorCode: text('error_code'),
  durationMs: integer('duration_ms'), ip: text('ip'),
  country: text('country'), region: text('region'), outcome: text('outcome'), userAgent: text('user_agent'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  index('api_audit_log_created_idx').on(t.createdAt.desc()),
  index('api_audit_log_key_created_idx').on(t.keyId, t.createdAt.desc()),
  index('api_audit_log_user_created_idx').on(t.userId, t.createdAt.desc()),
  index('api_audit_log_outcome_created_idx').on(t.outcome, t.createdAt.desc()),
  check('api_audit_log_outcome_check', sql`${t.outcome} IS NULL OR ${t.outcome} IN ('allowed', 'geo_blocked', 'scope_denied', 'rate_limited', 'revoked', 'unauthorized', 'error')`),
]).enableRLS();
export const apiRateCounters = pgTable('api_rate_counters', {
  keyId: bigint('key_id', { mode: 'number' }).notNull().references(() => apiKeys.id, { onDelete: 'cascade' }),
  bucket: text('bucket').notNull(), windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
  count: integer('count').notNull().default(0),
}, t => [primaryKey({ columns: [t.keyId, t.bucket, t.windowStart] }),
  check('api_rate_counters_bucket_check', sql`${t.bucket} IN ('read:minute', 'write:minute')`),
  check('api_rate_counters_count_check', sql`${t.count} >= 0`)]).enableRLS();

export const apiIdempotencyKeys = pgTable('api_idempotency_keys', {
  keyId: bigint('key_id', { mode: 'number' }).notNull().references(() => apiKeys.id, { onDelete: 'cascade' }),
  method: text('method').notNull(),
  route: text('route').notNull(),
  idempotencyKey: text('idempotency_key').notNull(),
  requestHash: text('request_hash').notNull(),
  status: smallint('status').notNull(),
  responseBody: jsonb('response_body').notNull(),
  resourceId: integer('resource_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull().default(sql`now() + interval '24 hours'`),
}, t => [
  primaryKey({ columns: [t.keyId, t.method, t.route, t.idempotencyKey] }),
  index('api_idempotency_keys_expires_idx').on(t.expiresAt),
  check('api_idempotency_keys_method_check', sql`${t.method} IN ('POST')`),
  check('api_idempotency_keys_route_check', sql`length(${t.route}) BETWEEN 1 AND 255`),
  check('api_idempotency_keys_key_check', sql`length(${t.idempotencyKey}) BETWEEN 1 AND 128`),
  check('api_idempotency_keys_hash_check', sql`${t.requestHash} ~ '^[a-f0-9]{64}$'`),
]).enableRLS();

// ── Activity v2 & Tool Utilization Telemetry (drizzle/0024) ──────────────
// Server-only tables (RLS enabled, no client grants).
export const userSessionEvents = pgTable('user_session_events', {
  id:         bigserial('id', { mode: 'number' }).primaryKey(),
  userId:     integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  eventType:  text('event_type').notNull(),
  ip:         text('ip'),
  country:    text('country'),
  region:     text('region'),
  city:       text('city'),
  deviceType: text('device_type').notNull().default('unknown'),
  browser:    text('browser'),
  os:         text('os'),
  createdAt:  timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, (t) => [
  index('user_session_events_created_idx').on(t.createdAt.desc()),
  index('user_session_events_user_created_idx').on(t.userId, t.createdAt.desc()),
  check('user_session_events_event_type_check', sql`${t.eventType} IN ('login', 'logout')`),
  check('user_session_events_device_type_check', sql`${t.deviceType} IN ('desktop', 'mobile', 'tablet', 'unknown')`),
]).enableRLS();

export const toolUsageEvents = pgTable('tool_usage_events', {
  id:           bigserial('id', { mode: 'number' }).primaryKey(),
  userId:       integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  toolKey:      text('tool_key').notNull(),
  path:         text('path').notNull(),
  deviceType:   text('device_type').notNull().default('unknown'),
  windowBucket: timestamp('window_bucket', { withTimezone: true, mode: 'string' }).notNull(),
  createdAt:    timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, (t) => [
  unique('tool_usage_events_user_tool_window_uniq').on(t.userId, t.toolKey, t.windowBucket),
  index('tool_usage_events_created_idx').on(t.createdAt.desc()),
  index('tool_usage_events_tool_created_idx').on(t.toolKey, t.createdAt.desc()),
  index('tool_usage_events_user_created_idx').on(t.userId, t.createdAt.desc()),
  check('tool_usage_events_tool_key_check', sql`length(${t.toolKey}) BETWEEN 1 AND 64`),
  check('tool_usage_events_path_check', sql`length(${t.path}) BETWEEN 1 AND 255`),
  check('tool_usage_events_device_type_check', sql`${t.deviceType} IN ('desktop', 'mobile', 'tablet', 'unknown')`),
]).enableRLS();

// ── User Management Uploaded Documents (drizzle/0026) ─────────────────────
// Personnel files (IDs, contracts, etc.) stored in the private `user-documents`
// Supabase Storage bucket and surfaced as removable chips in User Management.
export const userDocuments = pgTable('user_documents', {
  id:          serial('id').primaryKey(),
  userId:      integer('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  fileName:    text('file_name').notNull(),
  storagePath: text('storage_path').notNull().unique(),
  mimeType:    text('mime_type').notNull(),
  sizeBytes:   integer('size_bytes').notNull(),
  uploadedBy:  integer('uploaded_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt:   timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
}, (t) => [
  index('user_documents_user_idx').on(t.userId, t.createdAt.desc()),
  check('user_documents_file_name_check', sql`length(${t.fileName}) BETWEEN 1 AND 255`),
  check('user_documents_size_bytes_check', sql`${t.sizeBytes} > 0`),
]).enableRLS();

