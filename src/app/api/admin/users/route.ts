import { NextResponse } from 'next/server';
import { unstable_cache, revalidateTag } from 'next/cache';
import { createAdminClient } from '@/lib/supabase/admin';
import { hash } from 'bcryptjs';
import { route, requireAdmin } from '@/lib/api';
import { recordAudit, buildUserPatchAudit } from '@/lib/audit';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { isGateableToolKey, defaultToolAccess, normalizeRole } from '@/lib/rbac';
import { USERS_LIST_TAG } from '@/lib/cache-tags';
import { removeUserFromAllProjects } from '@/lib/tickets';

export const runtime = 'nodejs';

function noStoreRoute<Args extends unknown[]>(handler: (...args: Args) => Promise<Response>) {
  const wrapped = route(handler);
  return async (...args: Args): Promise<Response> => {
    const res = await wrapped(...args);
    res.headers.set('Cache-Control', 'private, no-store');
    return res;
  };
}

function parseTextField(
  raw: unknown,
  label: string,
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: '' };
  if (typeof raw !== 'string') return { ok: false, error: `${label} must be a string` };
  if (raw.includes('\u0000')) return { ok: false, error: `${label} contains invalid characters` };
  return { ok: true, value: raw.trim() };
}

// Normalize a raw tool_access value (from a DB row) to a clean string[].
function readToolAccess(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter(isGateableToolKey) : [];
}

// Validate + dedup a client-supplied toolAccess array. Returns null if invalid.
function parseToolAccess(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  if (!raw.every(isGateableToolKey)) return null;
  return [...new Set(raw as string[])];
}

// Optional 'YYYY-MM-DD' date. Returns the trimmed value, null to clear, or
// undefined-as-error. Lenient: trusts the HTML date input format.
function parseDate(raw: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'Dates must be YYYY-MM-DD' };
  const s = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return { ok: false, error: 'Dates must be YYYY-MM-DD' };
  return { ok: true, value: s };
}

// Optional Google Drive (or any https) link.
function parseDriveUrl(raw: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string' || raw.includes('\u0000')) return { ok: false, error: 'Drive link must be a valid URL' };
  const s = raw.trim();
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, error: 'Drive link must be an http(s) URL' };
  } catch {
    return { ok: false, error: 'Drive link must be a valid URL' };
  }
  return { ok: true, value: s };
}

// All known role strings — any value outside this set is rejected
const VALID_ROLES = new Set([
  'intern', 'ic', 'lead', 'admin', 'founder', 'ceo', 'owner', 'superadmin',
  'team_lead', 'teamlead', 'manager', 'tl',
]);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[a-z0-9_.-]{2,64}$/;

// Parse an hourly rate. Returns:
//   { ok: true, value }  — value is a number rounded to 2dp, or null to clear
//   { ok: false, error } — invalid input
function parseHourlyRate(
  raw: unknown,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n)) return { ok: false, error: 'Hourly rate must be a number' };
  if (n < 0) return { ok: false, error: 'Hourly rate cannot be negative' };
  if (n >= 100_000_000) return { ok: false, error: 'Hourly rate is too large' };
  return { ok: true, value: Math.round(n * 100) / 100 };
}

// Optional whole-number approved weekly hours — the per-user base for the
// overtime cap/allowance. Defaults to 15 when omitted; bounded 1–60.
function parseApprovedHours(raw: unknown): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: 15 };
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(n)) return { ok: false, error: 'Approved hours must be a whole number' };
  if (n < 1 || n > 60) return { ok: false, error: 'Approved hours must be between 1 and 60' };
  return { ok: true, value: n };
}

// Optional 'HH:MM' 24-hour PHT schedule time. '' / null clears it.
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
function parseHhmm(raw: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: 'Schedule time must be HH:MM (24-hour)' };
  const s = raw.trim();
  if (!HHMM_RE.test(s)) return { ok: false, error: 'Schedule time must be HH:MM (24-hour)' };
  return { ok: true, value: s };
}

// Find a Supabase Auth user by email. supabase-js admin has no direct email
// lookup, so we paginate listUsers. Used to recover orphaned auth accounts
// (in auth.users but with no public.users profile row).
async function findAuthUserByEmail(
  admin: ReturnType<typeof createAdminClient>,
  email: string,
): Promise<{ id: string } | null> {
  const target = email.toLowerCase();
  for (let page = 1; page <= 25; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error || !data.users.length) return null;
    const hit = data.users.find((u) => (u.email ?? '').toLowerCase() === target);
    if (hit) return { id: hit.id };
    if (data.users.length < 200) return null;
  }
  return null;
}

const getCachedUserRows = unstable_cache(
  async () => {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from('users')
      .select('id, username, name, email, role, team, job_title, member_code, hourly_rate_usd, is_active, api_access_enabled, tool_access, date_of_birth, location, start_date, end_date, end_date_auto_renew, drive_url, approved_hours_per_week, schedule_pht_start, schedule_pht_end, setup_email_sent_at')
      .order('name');
    if (error) throw new Error(`getCachedUserRows: ${error.message}`);
    return data ?? [];
  },
  ['admin-user-rows'],
  { revalidate: 300, tags: [USERS_LIST_TAG] },
);

export const GET = noStoreRoute(async () => {
  await requireAdmin();

  const allUsers = await getCachedUserRows();

  const mapped = allUsers.map((u: Record<string, unknown>) => ({
    id:            u.id,
    username:      u.username,
    name:          u.name,
    email:         u.email,
    role:          u.role,
    team:          u.team,
    jobTitle:      u.job_title,
    memberCode:    u.member_code,
    hourlyRateUsd: u.hourly_rate_usd == null ? null : Number(u.hourly_rate_usd),
    isActive:      Boolean(u.is_active),
    apiAccessEnabled: Boolean(u.api_access_enabled ?? true),
    toolAccess:    readToolAccess(u.tool_access),
    dateOfBirth:   u.date_of_birth ?? null,
    location:      u.location ?? null,
    startDate:     u.start_date ?? null,
    endDate:       u.end_date ?? null,
    endDateAutoRenew: Boolean(u.end_date_auto_renew ?? false),
    driveUrl:      u.drive_url ?? null,
    approvedHoursPerWeek: u.approved_hours_per_week == null ? 15 : Number(u.approved_hours_per_week),
    schedulePhtStart: u.schedule_pht_start ?? null,
    schedulePhtEnd:   u.schedule_pht_end ?? null,
    setupEmailSentAt: u.setup_email_sent_at ?? null,
  }));

  return NextResponse.json({ users: mapped });
});

// POST — create a new user in Supabase Auth + public.users
export const POST = noStoreRoute(async (req: Request) => {
  const session = await requireAdmin();
  await enforceRateLimit({ key: keyByUser('admin-users-write', session.id), limit: 30, windowSeconds: 60 });

  let rawBody: unknown;
  try { rawBody = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const body = rawBody as {
    email?: unknown;
    password?: unknown;
    name?: unknown;
    username?: unknown;
    role?: unknown;
    team?: unknown;
    jobTitle?: unknown;
    memberCode?: unknown;
    hourlyRateUsd?: number | string | null;
    dateOfBirth?: string | null;
    location?: unknown;
    startDate?: string | null;
    endDate?: string | null;
    endDateAutoRenew?: unknown;
    driveUrl?: string | null;
    approvedHoursPerWeek?: number | string | null;
    schedulePhtStart?: string | null;
    schedulePhtEnd?: string | null;
    apiAccessEnabled?: unknown;
    toolAccess?: unknown;
  };

  const jobTitleParsed = parseTextField(body.jobTitle, 'Job title');
  if (!jobTitleParsed.ok) return NextResponse.json({ error: jobTitleParsed.error }, { status: 400 });
  if (!jobTitleParsed.value) return NextResponse.json({ error: 'Job title is required' }, { status: 400 });

  const teamParsed = parseTextField(body.team, 'Department');
  if (!teamParsed.ok) return NextResponse.json({ error: teamParsed.error }, { status: 400 });
  if (!teamParsed.value) return NextResponse.json({ error: 'Department is required' }, { status: 400 });

  if (body.approvedHoursPerWeek === undefined || body.approvedHoursPerWeek === null || body.approvedHoursPerWeek === '') {
    return NextResponse.json({ error: 'Approved hours per week is required' }, { status: 400 });
  }

  const phtStartRaw = parseTextField(body.schedulePhtStart, 'Schedule start');
  if (!phtStartRaw.ok) return NextResponse.json({ error: phtStartRaw.error }, { status: 400 });
  if (!phtStartRaw.value) return NextResponse.json({ error: 'Schedule start is required' }, { status: 400 });

  const phtEndRaw = parseTextField(body.schedulePhtEnd, 'Schedule end');
  if (!phtEndRaw.ok) return NextResponse.json({ error: phtEndRaw.error }, { status: 400 });
  if (!phtEndRaw.value) return NextResponse.json({ error: 'Schedule end is required' }, { status: 400 });

  const driveRaw = parseTextField(body.driveUrl, 'Google Drive link');
  if (!driveRaw.ok) return NextResponse.json({ error: driveRaw.error }, { status: 400 });

  const locationParsed = parseTextField(body.location, 'Location');
  if (!locationParsed.ok) return NextResponse.json({ error: locationParsed.error }, { status: 400 });
  if (locationParsed.value.length > 200) return NextResponse.json({ error: 'Location is too long' }, { status: 400 });

  if (body.endDateAutoRenew !== undefined && typeof body.endDateAutoRenew !== 'boolean') {
    return NextResponse.json({ error: 'endDateAutoRenew must be a boolean' }, { status: 400 });
  }
  const endDateAutoRenew = body.endDateAutoRenew === true;

  if (body.apiAccessEnabled !== undefined && typeof body.apiAccessEnabled !== 'boolean') {
    return NextResponse.json({ error: 'apiAccessEnabled must be a boolean' }, { status: 400 });
  }
  const apiAccessEnabled = body.apiAccessEnabled === undefined ? true : body.apiAccessEnabled;

  let customToolAccess: string[] | null = null;
  if (body.toolAccess !== undefined) {
    customToolAccess = parseToolAccess(body.toolAccess);
    if (!customToolAccess) return NextResponse.json({ error: 'toolAccess must be an array of valid tool keys' }, { status: 400 });
  }

  const rate = parseHourlyRate(body.hourlyRateUsd);
  if (!rate.ok) return NextResponse.json({ error: rate.error }, { status: 400 });
  const dob = parseDate(body.dateOfBirth);
  if (!dob.ok) return NextResponse.json({ error: `Date of birth: ${dob.error}` }, { status: 400 });
  const start = parseDate(body.startDate);
  if (!start.ok) return NextResponse.json({ error: `Start date: ${start.error}` }, { status: 400 });
  const end = endDateAutoRenew ? { ok: true as const, value: null } : parseDate(body.endDate);
  if (!end.ok) return NextResponse.json({ error: `End date: ${end.error}` }, { status: 400 });
  const drive = parseDriveUrl(driveRaw.value);
  if (!drive.ok) return NextResponse.json({ error: drive.error }, { status: 400 });
  const approvedHours = parseApprovedHours(body.approvedHoursPerWeek);
  if (!approvedHours.ok) return NextResponse.json({ error: approvedHours.error }, { status: 400 });
  const phtStart = parseHhmm(phtStartRaw.value);
  if (!phtStart.ok) return NextResponse.json({ error: `Schedule start: ${phtStart.error}` }, { status: 400 });
  const phtEnd = parseHhmm(phtEndRaw.value);
  if (!phtEnd.ok) return NextResponse.json({ error: `Schedule end: ${phtEnd.error}` }, { status: 400 });

  const emailParsed = parseTextField(body.email, 'Email');
  if (!emailParsed.ok) return NextResponse.json({ error: emailParsed.error }, { status: 400 });
  const passwordParsed = parseTextField(body.password, 'Password');
  if (!passwordParsed.ok) return NextResponse.json({ error: passwordParsed.error }, { status: 400 });
  const nameParsed = parseTextField(body.name, 'Full name');
  if (!nameParsed.ok) return NextResponse.json({ error: nameParsed.error }, { status: 400 });
  const usernameParsed = parseTextField(body.username, 'Username');
  if (!usernameParsed.ok) return NextResponse.json({ error: usernameParsed.error }, { status: 400 });
  const roleParsed = parseTextField(body.role, 'Role');
  if (!roleParsed.ok) return NextResponse.json({ error: roleParsed.error }, { status: 400 });
  const memberCodeParsed = parseTextField(body.memberCode, 'Member code');
  if (!memberCodeParsed.ok) return NextResponse.json({ error: memberCodeParsed.error }, { status: 400 });

  const email    = emailParsed.value.toLowerCase();
  const password = passwordParsed.value;
  const name     = nameParsed.value;
  const username = usernameParsed.value.toLowerCase();
  const role     = roleParsed.value || 'ic';
  const team     = teamParsed.value || null;
  const location = locationParsed.value || null;
  const memberCode = memberCodeParsed.value || null;
  const jobTitle = jobTitleParsed.value || null;
  // Default Access: pre-fill tool access from role + department unless admin explicitly set tools.
  const resolvedToolAccess = customToolAccess ?? defaultToolAccess(normalizeRole(role), team);

  if (!email || !password || !name || !username) {
    return NextResponse.json(
      { error: 'email, password, name, and username are all required' },
      { status: 400 },
    );
  }
  if (!EMAIL_RE.test(email)) {
    return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
  }
  if (!USERNAME_RE.test(username)) {
    return NextResponse.json({ error: 'Username must be 2–64 chars: letters, numbers, _ . -' }, { status: 400 });
  }
  if (password.length < 8) {
    return NextResponse.json({ error: 'Password must be at least 8 characters' }, { status: 400 });
  }
  if (role !== 'ic' && !VALID_ROLES.has(role)) {
    return NextResponse.json({ error: 'Invalid role' }, { status: 400 });
  }

  const admin = createAdminClient();

  // 1. Create in Supabase Auth — self-healing. If the email already exists in
  //    Auth but has NO public.users profile (an orphaned auth account left by a
  //    half-finished create or a deleted profile), adopt that auth user instead
  //    of failing — otherwise the email is permanently un-registerable.
  let authUserId: string;
  try {
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    if (error) {
      const alreadyExists = error.message.toLowerCase().includes('already') || error.message.includes('exists');
      if (!alreadyExists) {
        console.error('[admin/users] auth createUser failed:', error);
        return NextResponse.json({ error: 'Failed to create login account' }, { status: 500 });
      }
      // A real profile with this email → genuine duplicate.
      const { data: existingProfile } = await admin.from('users').select('id').eq('email', email).maybeSingle();
      if (existingProfile) {
        return NextResponse.json({ error: 'A user with that email already exists' }, { status: 409 });
      }
      // Orphaned auth account → recover it: locate it, reset its password +
      // confirm its email, and reuse its id for the new profile below.
      const orphan = await findAuthUserByEmail(admin, email);
      if (!orphan) {
        return NextResponse.json(
          { error: 'That email is registered in auth but its account could not be located. Please contact an administrator.' },
          { status: 409 },
        );
      }
      const { error: fixErr } = await admin.auth.admin.updateUserById(orphan.id, { password, email_confirm: true });
      if (fixErr) {
        console.error('[admin/users] auth account recovery failed:', fixErr);
        return NextResponse.json({ error: 'Failed to recover existing login account' }, { status: 500 });
      }
      authUserId = orphan.id;
    } else {
      authUserId = data.user.id;
    }
  } catch (err) {
    console.error('[admin/users] auth setup failed:', err);
    return NextResponse.json({ error: 'Failed to create login account' }, { status: 500 });
  }

  // 2. Insert into public.users
  try {
    const passwordHash = await hash(password, 10);
    const now = new Date().toISOString();
    const { data: inserted, error: dbErr } = await admin
      .from('users')
      .insert({
        username,
        password_hash: passwordHash,
        name,
        email,
        role,
        team,
        job_title:   jobTitle,
        member_code: memberCode,
        hourly_rate_usd: rate.value,
        date_of_birth: dob.value,
        location,
        start_date:    start.value,
        end_date:      end.value,
        end_date_auto_renew: endDateAutoRenew,
        drive_url:     drive.value,
        approved_hours_per_week: approvedHours.value,
        schedule_pht_start: phtStart.value,
        schedule_pht_end:   phtEnd.value,
        api_access_enabled: apiAccessEnabled,
        tool_access:   resolvedToolAccess,
        is_active:  1,
        created_at: now,
        updated_at: now,
      })
      .select('id, username, name, email, role, team, job_title, member_code, hourly_rate_usd, is_active, api_access_enabled, tool_access, date_of_birth, location, start_date, end_date, end_date_auto_renew, drive_url, approved_hours_per_week, schedule_pht_start, schedule_pht_end, setup_email_sent_at')
      .single();

    if (dbErr) throw new Error(dbErr.message);

    await recordAudit({
      actorId: session.id,
      action: 'user.created',
      targetUserId: inserted.id as number,
      details: { role, team },
    });

    try {
      revalidateTag(USERS_LIST_TAG, { expire: 0 });
    } catch {
      // Best-effort cache invalidation — must not roll back the user we just created.
    }

    return NextResponse.json({
      user: {
        id:            inserted.id,
        username:      inserted.username,
        name:          inserted.name,
        email:         inserted.email,
        role:          inserted.role,
        team:          inserted.team,
        jobTitle:      inserted.job_title,
        memberCode:    inserted.member_code,
        hourlyRateUsd: inserted.hourly_rate_usd == null ? null : Number(inserted.hourly_rate_usd),
        isActive:      Boolean(inserted.is_active),
        apiAccessEnabled: Boolean(inserted.api_access_enabled ?? true),
        toolAccess:    readToolAccess(inserted.tool_access),
        dateOfBirth:   inserted.date_of_birth ?? null,
        location:      inserted.location ?? null,
        startDate:     inserted.start_date ?? null,
        endDate:       inserted.end_date ?? null,
        endDateAutoRenew: Boolean(inserted.end_date_auto_renew ?? false),
        driveUrl:      inserted.drive_url ?? null,
        approvedHoursPerWeek: inserted.approved_hours_per_week == null ? 15 : Number(inserted.approved_hours_per_week),
        schedulePhtStart: inserted.schedule_pht_start ?? null,
        schedulePhtEnd:   inserted.schedule_pht_end ?? null,
        setupEmailSentAt: inserted.setup_email_sent_at ?? null,
      },
    }, { status: 201 });
  } catch (err) {
    // Roll back the Supabase Auth user if DB insert fails
    try { await admin.auth.admin.deleteUser(authUserId); } catch { /* best-effort */ }

    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('users_email_unique') || msg.includes('unique')) {
      return NextResponse.json({ error: 'Email or username already in use' }, { status: 409 });
    }
    console.error('[admin/users] db insert failed:', err);
    return NextResponse.json({ error: 'Failed to create user in database' }, { status: 500 });
  }
});

export const PATCH = noStoreRoute(async (req: Request) => {
  const session = await requireAdmin();
  await enforceRateLimit({ key: keyByUser('admin-users-write', session.id), limit: 30, windowSeconds: 60 });

  let body: {
    id?: number;
    name?: string;
    username?: string;
    email?: string;
    jobTitle?: string | null;
    role?: string;
    isActive?: number;
    team?: string | null;
    location?: string | null;
    memberCode?: string | null;
    hourlyRateUsd?: number | string | null;
    toolAccess?: string[];
    dateOfBirth?: string | null;
    startDate?: string | null;
    endDate?: string | null;
    endDateAutoRenew?: boolean;
    driveUrl?: string | null;
    approvedHoursPerWeek?: number | string | null;
    schedulePhtStart?: string | null;
    schedulePhtEnd?: string | null;
  } = {};
  try { body = await req.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  if (typeof body.id !== 'number' || !Number.isInteger(body.id) || body.id <= 0 || body.id > 2147483647) {
    return NextResponse.json({ error: 'id must be a valid positive integer' }, { status: 400 });
  }

  // Admins can change their own role here; every other field on their own
  // account still must go through the profile page.
  if (body.id === session.id) {
    const otherFieldsPresent = Object.keys(body).some((k) => k !== 'id' && k !== 'role');
    if (otherFieldsPresent || body.role === undefined) {
      return NextResponse.json({ error: 'You can only change your own role here — use the profile page for other fields' }, { status: 403 });
    }
  }

  if (body.role !== undefined && (typeof body.role !== 'string' || !VALID_ROLES.has(body.role))) {
    return NextResponse.json({ error: `Invalid role. Allowed: ${[...VALID_ROLES].join(', ')}` }, { status: 400 });
  }
  if (body.isActive !== undefined && body.isActive !== 0 && body.isActive !== 1) {
    return NextResponse.json({ error: 'isActive must be 0 or 1' }, { status: 400 });
  }

  let toolAccessUpdate: string[] | undefined;
  if (body.toolAccess !== undefined) {
    const parsed = parseToolAccess(body.toolAccess);
    if (!parsed) return NextResponse.json({ error: 'toolAccess must be an array of valid tool keys' }, { status: 400 });
    toolAccessUpdate = parsed;
  }

  const updates: Record<string, unknown> = {};
  // Identity fields (legal name, company email, contract job title) are
  // admin-owned — the profile page can't change them. Everything else
  // (attendance, timesheets, tickets, …) references users.id, so renames
  // and email changes carry the user's history along with them.
  if (body.name !== undefined) {
    const parsed = parseTextField(body.name, 'Full name');
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    if (!parsed.value) return NextResponse.json({ error: 'Full name is required' }, { status: 400 });
    if (parsed.value.length > 200) return NextResponse.json({ error: 'Full name is too long' }, { status: 400 });
    updates.name = parsed.value;
  }
  if (body.jobTitle !== undefined) {
    const parsed = parseTextField(body.jobTitle, 'Job title');
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    updates.job_title = parsed.value || null;
  }
  if (body.username !== undefined) {
    const parsed = parseTextField(body.username, 'Username');
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const username = parsed.value.toLowerCase();
    if (!USERNAME_RE.test(username)) {
      return NextResponse.json({ error: 'Username must be 2–64 chars: letters, numbers, _ . -' }, { status: 400 });
    }
    updates.username = username;
  }
  let newEmail: string | undefined;
  if (body.email !== undefined) {
    const parsed = parseTextField(body.email, 'Email');
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    newEmail = parsed.value.toLowerCase();
    if (!EMAIL_RE.test(newEmail)) return NextResponse.json({ error: 'Invalid email address' }, { status: 400 });
    updates.email = newEmail;
  }
  if (body.role !== undefined)          updates.role           = body.role;
  if (body.isActive !== undefined)      updates.is_active      = body.isActive;
  if (body.team !== undefined) {
    const parsed = parseTextField(body.team, 'Department');
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    updates.team = parsed.value || null;
  }
  if (body.location !== undefined) {
    const parsed = parseTextField(body.location, 'Location');
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    if (parsed.value.length > 200) return NextResponse.json({ error: 'Location is too long' }, { status: 400 });
    updates.location = parsed.value || null;
  }
  if (body.memberCode !== undefined) {
    const parsed = parseTextField(body.memberCode, 'Member code');
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    updates.member_code = parsed.value || null;
  }
  if (toolAccessUpdate !== undefined)   updates.tool_access    = toolAccessUpdate;
  if (body.hourlyRateUsd !== undefined) {
    const rate = parseHourlyRate(body.hourlyRateUsd);
    if (!rate.ok) return NextResponse.json({ error: rate.error }, { status: 400 });
    updates.hourly_rate_usd = rate.value;
  }
  if (body.dateOfBirth !== undefined) {
    const d = parseDate(body.dateOfBirth);
    if (!d.ok) return NextResponse.json({ error: `Date of birth: ${d.error}` }, { status: 400 });
    updates.date_of_birth = d.value;
  }
  if (body.startDate !== undefined) {
    const d = parseDate(body.startDate);
    if (!d.ok) return NextResponse.json({ error: `Start date: ${d.error}` }, { status: 400 });
    updates.start_date = d.value;
  }
  if (body.endDateAutoRenew !== undefined) {
    if (typeof body.endDateAutoRenew !== 'boolean') {
      return NextResponse.json({ error: 'endDateAutoRenew must be a boolean' }, { status: 400 });
    }
    updates.end_date_auto_renew = body.endDateAutoRenew;
    if (body.endDateAutoRenew) {
      updates.end_date = null;
    }
  }
  if (body.endDate !== undefined && body.endDateAutoRenew !== true) {
    const d = parseDate(body.endDate);
    if (!d.ok) return NextResponse.json({ error: `End date: ${d.error}` }, { status: 400 });
    updates.end_date = d.value;
    if (d.value !== null && body.endDateAutoRenew === undefined) {
      updates.end_date_auto_renew = false;
    }
  }
  if (body.driveUrl !== undefined) {
    const u = parseDriveUrl(body.driveUrl);
    if (!u.ok) return NextResponse.json({ error: u.error }, { status: 400 });
    updates.drive_url = u.value;
  }
  if (body.approvedHoursPerWeek !== undefined) {
    const a = parseApprovedHours(body.approvedHoursPerWeek);
    if (!a.ok) return NextResponse.json({ error: a.error }, { status: 400 });
    updates.approved_hours_per_week = a.value;
  }
  if (body.schedulePhtStart !== undefined) {
    const t = parseHhmm(body.schedulePhtStart);
    if (!t.ok) return NextResponse.json({ error: `Schedule start: ${t.error}` }, { status: 400 });
    updates.schedule_pht_start = t.value;
  }
  if (body.schedulePhtEnd !== undefined) {
    const t = parseHhmm(body.schedulePhtEnd);
    if (!t.ok) return NextResponse.json({ error: `Schedule end: ${t.error}` }, { status: 400 });
    updates.schedule_pht_end = t.value;
  }

  if (Object.keys(updates).length === 0) {
    return NextResponse.json({ error: 'No fields to update' }, { status: 400 });
  }

  updates.updated_at = new Date().toISOString();

  const admin = createAdminClient();
  const { data: before, error: beforeErr } = await admin
    .from('users')
    .select('role, is_active, tool_access, name, username, email, job_title, team, location, member_code, hourly_rate_usd, date_of_birth, start_date, end_date, end_date_auto_renew, drive_url, approved_hours_per_week, schedule_pht_start, schedule_pht_end')
    .eq('id', body.id)
    .maybeSingle();

  if (beforeErr) {
    console.error('[admin/users] before lookup failed:', beforeErr);
    return NextResponse.json({ error: 'Failed to look up user' }, { status: 500 });
  }
  if (!before) {
    return NextResponse.json({ error: 'User not found' }, { status: 404 });
  }

  // Email change: getSession() resolves the signed-in Supabase Auth user to
  // public.users BY EMAIL, so the auth account's email must move in lockstep
  // or the user is locked out. Update auth first, then the profile row, and
  // roll the auth email back if the profile write fails.
  let authEmailRollback: { authId: string; email: string } | null = null;
  const oldEmail = before ? String(before.email).toLowerCase() : null;
  if (newEmail !== undefined && oldEmail !== null && newEmail !== oldEmail) {
    const { data: clash } = await admin.from('users').select('id').eq('email', newEmail).neq('id', body.id).maybeSingle();
    if (clash) return NextResponse.json({ error: 'Another user already has that email' }, { status: 409 });

    const authUser = await findAuthUserByEmail(admin, oldEmail);
    if (authUser) {
      const { error: authErr } = await admin.auth.admin.updateUserById(authUser.id, { email: newEmail, email_confirm: true });
      if (authErr) {
        const taken = /already|exists|registered/i.test(authErr.message);
        if (!taken) console.error('[admin/users] auth email update failed:', authErr);
        return NextResponse.json(
          { error: taken ? 'That email is already registered to another login account' : 'Failed to update login email' },
          { status: taken ? 409 : 500 },
        );
      }
      authEmailRollback = { authId: authUser.id, email: oldEmail };
    }
    // No auth account yet (user never signed in) → only the profile row changes.
  }

  if (typeof updates.username === 'string') {
    const { data: clash } = await admin.from('users').select('id').eq('username', updates.username).neq('id', body.id).maybeSingle();
    if (clash) {
      if (authEmailRollback) {
        try {
          await admin.auth.admin.updateUserById(authEmailRollback.authId, { email: authEmailRollback.email, email_confirm: true });
        } catch { /* best-effort */ }
      }
      return NextResponse.json({ error: 'Another user already has that username' }, { status: 409 });
    }
  }

  const { error: updateError } = await admin.from('users').update(updates).eq('id', body.id);
  if (updateError) {
    if (authEmailRollback) {
      try {
        await admin.auth.admin.updateUserById(authEmailRollback.authId, { email: authEmailRollback.email, email_confirm: true });
      } catch { /* best-effort */ }
    }
    const conflict = /unique|duplicate/i.test(updateError.message);
    if (!conflict) {
      console.error('[admin/users] update failed:', updateError);
    }
    return NextResponse.json(
      { error: conflict ? 'Another user already has that email or username' : 'Failed to update user' },
      { status: conflict ? 409 : 500 },
    );
  }

  const { data: updated, error: updatedErr } = await admin
    .from('users')
    .select('id, username, name, email, role, team, job_title, member_code, hourly_rate_usd, is_active, api_access_enabled, tool_access, date_of_birth, location, start_date, end_date, end_date_auto_renew, drive_url, approved_hours_per_week, schedule_pht_start, schedule_pht_end, setup_email_sent_at')
    .eq('id', body.id)
    .maybeSingle();

  if (updatedErr) {
    console.error('[admin/users] post-update read failed:', updatedErr);
    return NextResponse.json({ error: 'Failed to load updated user' }, { status: 500 });
  }
  if (!updated) return NextResponse.json({ error: 'User not found' }, { status: 404 });

  if (before) {
    // Audit a tool-access change on its own (with the added/removed diff).
    const beforeTools = readToolAccess(before.tool_access);
    const afterTools = readToolAccess(updated.tool_access);
    const added = afterTools.filter((t) => !beforeTools.includes(t));
    const removed = beforeTools.filter((t) => !afterTools.includes(t));
    if (added.length || removed.length) {
      await recordAudit({ actorId: session.id, action: 'user.tool_access_changed', targetUserId: body.id, details: { added, removed } });
    }
    // Audit role/active/other-field edits with a per-field before/after
    // (private values are masked when the log is read). Skipped when nothing
    // actually changed, and identity/tool access are logged on their own.
    const activeChanged = Number(before.is_active) !== Number(updated.is_active);
    const identityChanges: Record<string, { from: unknown; to: unknown }> = {};
    if (String(before.name) !== String(updated.name)) identityChanges.name = { from: before.name, to: updated.name };
    if (String(before.username) !== String(updated.username)) identityChanges.username = { from: before.username, to: updated.username };
    if (String(before.email) !== String(updated.email)) identityChanges.email = { from: before.email, to: updated.email };
    if ((before.job_title ?? null) !== (updated.job_title ?? null)) identityChanges.jobTitle = { from: before.job_title ?? null, to: updated.job_title ?? null };
    if (Object.keys(identityChanges).length) {
      await recordAudit({ actorId: session.id, action: 'user.identity_changed', targetUserId: body.id, details: identityChanges });
    }
    // Deactivation removes the user from every project — membership and
    // any work items they were still assigned to — so they stop showing
    // up anywhere in ticketing once they're no longer active.
    if (activeChanged && Number(updated.is_active) === 0) {
      await removeUserFromAllProjects(body.id);
    }
    // Auto-revoke personal AI API keys when deactivated or demoted below Lead
    // so a future re-promotion cannot resurrect old keys.
    const beforeNormRole = normalizeRole(String(before.role ?? 'ic'));
    const afterNormRole = normalizeRole(String(updated.role ?? 'ic'));
    const deactivated = activeChanged && Number(updated.is_active) === 0;
    const demotedBelowLead =
      (beforeNormRole === 'lead' || beforeNormRole === 'admin') &&
      afterNormRole !== 'lead' &&
      afterNormRole !== 'admin';
    if (deactivated || demotedBelowLead) {
      const nowIso = new Date().toISOString();
      const revokeReason = deactivated ? 'User account deactivated' : 'Role demoted below Lead';
      const { data: revokedRows, error: revokeErr } = await admin
        .from('api_keys')
        .update({
          revoked_at: nowIso,
          revoked_by: session.id,
          revoke_reason: revokeReason,
        })
        .eq('user_id', body.id)
        .is('revoked_at', null)
        .gt('expires_at', nowIso)
        .select('id');
      if (revokeErr) {
        console.error('[admin/users] auto-revoke API keys failed:', revokeErr);
      } else if (Array.isArray(revokedRows) && revokedRows.length > 0) {
        await recordAudit({
          actorId: session.id,
          action: 'api_key.revoked',
          targetUserId: body.id,
          details: {
            autoRevoked: true,
            reason: revokeReason,
            revokedKeyCount: revokedRows.length,
            keyIds: revokedRows.map((r) => (r as { id: number }).id),
          },
        });
      }
    }
    const patchAudit = buildUserPatchAudit(
      { ...before, role: String(before.role), is_active: Number(before.is_active) },
      { ...updated, role: String(updated.role), is_active: Number(updated.is_active) },
    );
    if (patchAudit) {
      await recordAudit({ actorId: session.id, action: patchAudit.action, targetUserId: body.id, details: patchAudit.details });
    }
  }

  revalidateTag(USERS_LIST_TAG, { expire: 0 });

  return NextResponse.json({
    user: {
      id:            updated.id,
      username:      updated.username,
      name:          updated.name,
      email:         updated.email,
      role:          updated.role,
      team:          updated.team,
      jobTitle:      updated.job_title,
      memberCode:    updated.member_code,
      hourlyRateUsd: updated.hourly_rate_usd == null ? null : Number(updated.hourly_rate_usd),
      isActive:      Boolean(updated.is_active),
      apiAccessEnabled: Boolean(updated.api_access_enabled ?? true),
      toolAccess:    readToolAccess(updated.tool_access),
      dateOfBirth:   updated.date_of_birth ?? null,
      location:      updated.location ?? null,
      startDate:     updated.start_date ?? null,
      endDate:       updated.end_date ?? null,
      endDateAutoRenew: Boolean(updated.end_date_auto_renew ?? false),
      driveUrl:      updated.drive_url ?? null,
      approvedHoursPerWeek: updated.approved_hours_per_week == null ? 15 : Number(updated.approved_hours_per_week),
      schedulePhtStart: updated.schedule_pht_start ?? null,
      schedulePhtEnd:   updated.schedule_pht_end ?? null,
      setupEmailSentAt: updated.setup_email_sent_at ?? null,
    },
  });
});
