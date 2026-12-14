# User Management UI/UX Revamp Plan

**Repository:** `Romega-Solutions/RS-Tool-Ticketing-System`
**Target Route:** `portal.romega-solutions.com/admin/users`
**Branch:** `feat/user-management-ui-ux-revamp`
**RS Portal Project:** `RTS` (`Romega Portal - General`)

---

## Scope & Target Files

1. **Navigation & Tab Consolidation**
   - `src/components/users-admin-tabs.tsx`: Remove standalone `Tool Access` tab; retain `Users`, `Activity`, `Tool Usage`, and `API Keys`.
   - Remove `src/components/tool-access-matrix.tsx`.

2. **Users Table, Search & Grouped Columns Menu**
   - `src/components/user-management-table.tsx`:
     - Add toolbar `Search` input alongside `Filter`, `Columns`, and `Add User`.
     - Align `Approved Hours` left, center `Status` dot, show avatars (`PersonAvatar`), format `Schedule` as 12-hour PHT (`08:30 PM - 12:30 AM PHT`), and display an `Auto-renew` pill in `End Date` when indefinite.
     - Replace text actions and the table `View` button with icon-only buttons (`Pencil`, `Mail`/`MailCheck`, red `Trash2`, plus `RotateCcw` for inactive rows) with hover tooltips. Move Admin `View as` into the `Edit User Profile` modal header.
     - Group `Columns` dropdown into alphabetical `PROFILE` (`Date of Birth`, `Email`, `File`, `Location`, `Member Code`) and `WORK PROFILE` (`AI API`, `Approved Hours`, `Department`, `End Date`, `Hourly Rate`, `Reports To`, `Role`, `Schedule`, `Start Date`, `Status`, `Tool Access`), defaulting to the 7 expected work profile columns (`usersTableColumns:v2`).
   - `src/lib/schedule.ts`: Add `formatPhtRange12h`.

3. **Hierarchical Tri-State Tool Access Popover**
   - `src/lib/tool-access-groups.ts` & `src/components/tool-access-popover.tsx`:
     - Wire to the 7 gateable Team Tools from `src/lib/rbac.ts` grouped into `HR & RECRUITING` (`Onboarding`, `Recruiting (ATS)`), `OPERATIONS` (`Briefing`, `PM`), and `MARKETING & SALES` (`Marketing`, `Research`, `Sales`).
     - Concise cell display (`All Tools (Admin)`, `None`, full category name, or individual tool names without `"1 Tool:"` prefixes).
     - Real-time search, indented child rows, tri-state parent checkboxes (empty, blue check, gray minus), soft-blue active rows with `Active` pill, and instant auto-save via `PATCH /api/admin/users`.

4. **4-Section Add & Edit User Profile Modals**
   - `src/components/user-profile-modal-sections.tsx`:
     - Shared 4-card layout (`Personal Profile`, `Work Profile`, `Hours & Schedule`, `Tool Access`) for both `Add New User` and `Edit User Profile`.
     - Hover `(i)` tooltips on `Full Name`, `Date of Birth`, `Location`, `Job Title`, `Department`, and `Reports To`.
     - `Approved Hours per Week` label update, `Indefinite (Auto-renews monthly)` End Date toggle, removable document chips + `+ Add File` upload (with backward compatibility for legacy `drive_url`), and `+ Manage Tools` popover trigger.

5. **Database, Storage & API Routes**
   - `src/db/schema.ts`: Add `users.location`, `users.end_date_auto_renew`, and `user_documents`.
   - `drizzle/0026_user_management_revamp.sql`: Idempotent migration adding columns, `user_documents` table, RLS, and `service_role` grants.
   - `docs/migrations/add-user-documents-bucket.sql`: Private `user-documents` Supabase Storage bucket (25 MB limit, PDF/images/DOCX).
   - `src/lib/direct-upload.ts`, `src/lib/storage.ts`, `src/lib/audit.ts`.
   - `src/app/api/admin/users/route.ts`, `src/app/(app)/admin/users/page.tsx`, `src/app/api/cron/sow-end-reminders/route.ts`.
   - `src/app/api/admin/users/[id]/documents/route.ts` and `src/app/api/admin/users/[id]/documents/[docId]/route.ts`.

---

## Privacy & Security Constraints

- `user_documents` bucket is private; downloads use 1-hour signed URLs and uploads use HMAC-verified direct signed upload URLs.
- `location`, `end_date_auto_renew`, `date_of_birth`, `hourly_rate_usd`, `drive_url`, and `user_documents` storage paths remain excluded from all AI/Bot API endpoints (`src/lib/bot-api/`).
- Admin self-edit remains restricted to role-only in `PATCH /api/admin/users`.
- Apply SQL migrations on staging first; never run SQL directly against production Supabase (`cqyzzgfpjtyujjotezij`) without explicit approval.

---

## Verification Steps

1. `npm test` (95 files, 1,182 tests passing, including `src/__tests__/tool-access-groups.test.ts`, `src/__tests__/admin-users-revamp.test.ts`, and `src/__tests__/supabase-write-columns.test.ts`).
2. `npm run verify` (ESLint 0 errors + Next.js 16 production build).
3. Apply migrations on staging:
   ```bash
   npx tsx --env-file=.env scripts/apply-migration.ts drizzle/0026_user_management_revamp.sql
   npx tsx --env-file=.env scripts/apply-migration.ts docs/migrations/add-user-documents-bucket.sql
   ```

---

## RS Portal Task Draft (Awaiting Approval Before Creation)

- **Project:** `RTS` (`Romega Portal - General`)
- **State:** `To Do`
- **Title:** `[Admin Users] Consolidate Tool Access and revamp User Management UI/UX`
- **Priority:** `Urgent` *(touches per-user access control and personnel PII/document uploads)*
- **Due Date:** `2027-01-01` *(Friday, at least 14 days from Dec 14, 2026)*
- **Assignee:** `Duane Vargas`

**Description:**

**Goal**
Streamline `/admin/users` by consolidating per-user Tool Access directly into the Users table and user modals, decluttering table controls, and organizing Add/Edit User forms into four scannable sections.

**Scope & Changes**
1. Remove the standalone `Tool Access` tab from User Management and integrate a hierarchical tri-state Tool Access popover into the `Users` table and both user modals with instant auto-save.
2. Add a toolbar `Search` input, align `Approved Hours` left and `Status` centered, format `Schedule` in 12-hour PHT, replace text action buttons with icon-only tooltips (moving `View as` into the Edit modal header), and group the `Columns` dropdown alphabetically into `PROFILE` and `WORK PROFILE`.
3. Refactor `Add New User` and `Edit User Profile` into the 4-section card layout (`Personal Profile`, `Work Profile`, `Hours & Schedule`, `Tool Access`) with `(i)` hover tooltips, `Location`, `Indefinite (Auto-renews monthly)` End Date toggle, and multi-file document uploads (`+ Add File` with removable chips).
4. Add additive Drizzle migration (`drizzle/0026_user_management_revamp.sql`), private `user-documents` bucket migration (`docs/migrations/add-user-documents-bucket.sql`), signed upload/download/delete API routes, and SOW reminder exclusion for auto-renewing contracts.

**Security & Acceptance Criteria**
- *Note: Do not expose `location`, `date_of_birth`, `hourly_rate_usd`, `drive_url`, or `user_documents` paths in any Bot/AI API responses.*
- `user-documents` bucket stays private with RLS enabled on `user_documents` and `service_role`-only grants.
- `npm test` and `npm run verify` pass with zero errors.
- Staging migrations apply cleanly before production release.
