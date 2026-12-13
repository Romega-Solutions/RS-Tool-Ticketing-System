import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';

// [AC-18 | AC-21 | SPEC-portal-api-phase2 | BR-001 | BR-003 | FR-009..FR-015 | NFR-001 | NFR-002]
const contract = JSON.parse(readFileSync('docs/bot-api/openapi.yaml', 'utf8'));

const PHASE1_PATHS = [
  '/me',
  '/projects',
  '/projects/{id}/states',
  '/tasks',
  '/tasks/{id}',
  '/tasks/{id}/comments',
  '/tasks/{id}/activity',
].map(p => '/api/bot/v1' + p);

const PHASE2_PATHS = [
  '/dashboard',
  '/attendance',
  '/timesheets',
  '/kpi/snapshot',
  '/time-approvals',
  '/weekly-reports',
  '/recruiting/candidates',
  '/recruiting/positions',
  '/onboarding/onboarders',
  '/sales/leads',
  '/pm/status-drafts',
  '/ceo/briefings',
  '/marketing/content-drafts',
  '/research/posts',
  '/admin/overview',
].map(p => '/api/bot/v1' + p);

const ALL_PATHS = [...PHASE1_PATHS, ...PHASE2_PATHS];

function hasParam(params: Array<{ name?: string; $ref?: string }>, name: string): boolean {
  if (name === 'If-None-Match') {
    return params.some(p => p.name === 'If-None-Match' || p.$ref === '#/components/parameters/conditional');
  }
  if (name === 'Idempotency-Key') {
    return params.some(p => p.name === 'Idempotency-Key' || p.$ref === '#/components/parameters/idempotencyKey');
  }
  return params.some(p => p.name === name || p.$ref?.endsWith('/' + name));
}

describe('Phase 2 read-only OpenAPI & route contract (20 endpoints)', () => {
  // [AC-18 | SPEC-portal-api-phase2 | BR-003 | NFR-002]
  it('excludes /api/bot/v1/rates route file and OpenAPI path', () => {
    expect(existsSync('src/app/api/bot/v1/rates/route.ts')).toBe(false);
    expect(contract.paths['/api/bot/v1/rates']).toBeUndefined();
  });

  // [AC-15 | AC-21 | SPEC-portal-api-phase2 | BR-001 | FR-009 | NFR-001]
  it('verifies all 20 route files exist, export guarded handlers, and declare expected scopes', () => {
    const WRITE_TASK_SCOPES: Record<string, string[]> = {
      '/api/bot/v1/tasks': ["scope: 'tasks:read'", "scope: 'portal:create'"],
      '/api/bot/v1/tasks/{id}': ["scope: 'tasks:read'", "scope: 'portal:update'", "scope: 'portal:delete'"],
      '/api/bot/v1/tasks/{id}/comments': ["scope: 'tasks:read'", "scope: 'portal:create'"],
    };

    for (const path of PHASE1_PATHS) {
      const file = 'src/app' + path.replaceAll('{id}', '[id]') + '/route.ts';
      expect(existsSync(file), `Missing Phase 1 route file: ${file}`).toBe(true);
      const source = readFileSync(file, 'utf8');
      expect(source.includes("runtime = 'nodejs'")).toBe(true);
      expect(source.includes("dynamic = 'force-dynamic'")).toBe(true);
      const expectedWriteScopes = WRITE_TASK_SCOPES[path];
      if (expectedWriteScopes) {
        expect(source.includes('botResourceRoute(')).toBe(true);
        for (const snippet of expectedWriteScopes) {
          expect(source.includes(snippet)).toBe(true);
        }
      } else {
        expect(source.includes("botRoute('tasks:read'")).toBe(true);
      }
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        expect(source.includes(`guarded as ${method}`)).toBe(true);
      }
    }

    for (const path of PHASE2_PATHS) {
      const file = 'src/app' + path.replaceAll('{id}', '[id]') + '/route.ts';
      expect(existsSync(file), `Missing Phase 2 route file: ${file}`).toBe(true);
      const source = readFileSync(file, 'utf8');
      expect(source.includes("runtime = 'nodejs'")).toBe(true);
      expect(source.includes("dynamic = 'force-dynamic'")).toBe(true);
      expect(source.includes("botRoute('portal:read'")).toBe(true);
      expect(source.includes('tasks:read')).toBe(false);
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        expect(source.includes(`guarded as ${method}`)).toBe(true);
      }
    }
  });

  // [AC-21 | SPEC-portal-api-phase2 | FR-009..FR-015 | NFR-001]
  it('defines all 20 paths in OpenAPI 3.1.0 with Bearer security, envelopes, and project-scoped task writes', () => {
    expect(contract.openapi).toBe('3.1.0');
    expect(contract.security).toEqual([{ BearerAuth: [] }]);
    expect(contract.components.securitySchemes.BearerAuth.scheme).toBe('bearer');
    expect(Object.keys(contract.paths).sort()).toEqual([...ALL_PATHS].sort());

    const EXPECTED_METHODS: Record<string, string[]> = {
      '/api/bot/v1/tasks': ['get', 'post'],
      '/api/bot/v1/tasks/{id}': ['get', 'patch', 'delete'],
      '/api/bot/v1/tasks/{id}/comments': ['get', 'post'],
    };

    const allowedCodes = new Set(['200', '304', '400', '401', '403', '404', '405', '429', '503']);
    for (const path of ALL_PATHS) {
      expect(Object.keys(contract.paths[path])).toEqual(EXPECTED_METHODS[path] ?? ['get']);
      const op = contract.paths[path].get;
      const codes = Object.keys(op.responses);
      for (const requiredCode of ['200', '304', '400', '401', '403', '405', '429', '503']) {
        expect(codes).toContain(requiredCode);
      }
      for (const code of codes) {
        expect(allowedCodes.has(code)).toBe(true);
      }
      expect(op.responses['304'].content).toBeUndefined();
      expect(op.responses['200'].content['application/json'].example.v).toBe(1);
      expect(Array.isArray(op.responses['200'].content['application/json'].example.untrusted)).toBe(true);
      expect(op.responses['429'].headers['Retry-After']).toBeDefined();
    }

    expect(hasParam(contract.paths['/api/bot/v1/tasks'].post.parameters, 'Idempotency-Key')).toBe(true);
    expect(hasParam(contract.paths['/api/bot/v1/tasks/{id}/comments'].post.parameters, 'Idempotency-Key')).toBe(true);
    expect(contract.paths['/api/bot/v1/tasks'].post.responses['201']).toBeDefined();
    expect(contract.paths['/api/bot/v1/tasks'].post.responses['409']).toBeDefined();
    expect(contract.paths['/api/bot/v1/tasks/{id}'].patch.responses['200']).toBeDefined();
    expect(contract.paths['/api/bot/v1/tasks/{id}'].delete.responses['200']).toBeDefined();
    expect(contract.paths['/api/bot/v1/tasks/{id}/comments'].post.responses['201']).toBeDefined();
    expect(contract.paths['/api/bot/v1/tasks/{id}/comments'].post.responses['409']).toBeDefined();

    for (const name of ['MeResponse', 'TaskResponse', 'ListResponse', 'DashboardResponse', 'AdminOverviewResponse', 'KpiSnapshotResponse', 'DeleteTaskResponse', 'CommentResponse']) {
      expect(contract.components.schemas[name].required).toEqual(['v', 'rid', 'data', 'untrusted']);
      expect(contract.components.schemas[name].additionalProperties).toBe(false);
    }
    expect(contract.components.schemas.DashboardResponse.properties.data.$ref).toBe('#/components/schemas/Dashboard');
    expect(contract.components.schemas.AdminOverviewResponse.properties.data.$ref).toBe('#/components/schemas/AdminOverview');
    expect(contract.components.schemas.KpiSnapshotResponse.properties.data.$ref).toBe('#/components/schemas/KpiSnapshot');
    expect(contract.components.schemas.Error.required).toEqual(['ok', 'rid', 'error']);

    const meAccount = contract.components.schemas.Me.properties.account;
    expect(meAccount.additionalProperties).toBe(false);
    expect(meAccount.required).toEqual([
      'id', 'name', 'username', 'role', 'role_display', 'team',
      'job_title', 'visible_tools', 'has_time_approvals', 'is_admin',
    ]);
    expect(Object.keys(meAccount.properties)).toEqual(meAccount.required);
    expect(meAccount.properties.role.enum).toEqual(['lead', 'admin']);
    expect(contract.components.schemas.Me.properties.scopes.items.enum).toEqual([
      'tasks:read', 'portal:read', 'portal:create', 'portal:update', 'portal:delete',
    ]);
    expect(Object.keys(contract.components.schemas.Me.properties.limits.properties)).toEqual([
      'read_per_min', 'write_per_min',
    ]);
  });

  // [AC-21 | SPEC-portal-api-phase2 | FR-009..FR-015 | NFR-004]
  it('documents filter, cursor, field, full mode, and cols contracts across Phase 1 and Phase 2 routes', () => {
    const taskParams = contract.paths['/api/bot/v1/tasks'].get.parameters;
    for (const name of ['project', 'state', 'priority', 'due_before', 'q', 'since', 'fields', 'limit', 'cursor']) {
      expect(hasParam(taskParams, name)).toBe(true);
    }
    expect(taskParams.find((p: { name?: string }) => p.name === 'project').required).toBe(true);
    expect(contract.components.parameters.limit.schema.maximum).toBe(100);
    expect(contract.paths['/api/bot/v1/tasks/{id}'].get.parameters.find((p: { name?: string }) => p.name === 'full').schema.enum).toEqual(['1']);

    expect(contract.paths['/api/bot/v1/dashboard'].get.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/DashboardResponse');
    expect(Object.keys(contract.components.schemas.Dashboard.properties)).toEqual([
      'date_pht', 'is_friday_report_due', 'my_hours', 'attendance_today', 'reports_summary',
      'workspace_priorities', 'my_tasks', 'upcoming_deadlines', 'blockers', 'project_health',
      'recent_activity', 'trunc',
    ]);
    expect(hasParam(contract.paths['/api/bot/v1/dashboard'].get.parameters, 'fields')).toBe(true);
    expect(hasParam(contract.paths['/api/bot/v1/dashboard'].get.parameters, 'If-None-Match')).toBe(true);

    expect(contract.paths['/api/bot/v1/admin/overview'].get.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/AdminOverviewResponse');
    expect(Object.keys(contract.components.schemas.AdminOverview.properties)).toEqual([
      'overtime_requests', 'overtime_trunc', 'presence_pings', 'presence_pings_trunc',
      'lms_summary', 'staff_directory', 'staff_trunc', 'trunc',
    ]);
    expect(hasParam(contract.paths['/api/bot/v1/admin/overview'].get.parameters, 'fields')).toBe(true);
    expect(hasParam(contract.paths['/api/bot/v1/admin/overview'].get.parameters, 'If-None-Match')).toBe(true);

    expect(contract.paths['/api/bot/v1/kpi/snapshot'].get.responses['200'].content['application/json'].schema.$ref).toBe('#/components/schemas/KpiSnapshotResponse');
    expect(Object.keys(contract.components.schemas.KpiSnapshot.properties)).toEqual([
      'window', 'members', 'attendance_weeks', 'timesheets', 'projects', 'tasks', 'trunc',
    ]);
    for (const paramName of ['start', 'end', 'projects', 'user_ids', 'fields', 'If-None-Match']) {
      expect(hasParam(contract.paths['/api/bot/v1/kpi/snapshot'].get.parameters, paramName)).toBe(true);
    }

    const phase2ListSpecs: Array<{ path: string; params: string[]; cols: string[] }> = [
      {
        path: '/api/bot/v1/attendance',
        params: ['limit', 'cursor', 'fields', 'week', 'month', 'If-None-Match'],
        cols: ['user_id', 'name', 'team', 'role', 'member_code', 'week_start', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'notes', 'submitted_at', 'edited_at', 'edited_by_name', 'timesheet_seconds_total', 'allowance_seconds', 'open_clocked_in_at', 'trunc'],
      },
      {
        path: '/api/bot/v1/timesheets',
        params: ['limit', 'cursor', 'fields', 'start', 'end', 'user_id', 'If-None-Match'],
        cols: ['id', 'user_id', 'name', 'team', 'role', 'date', 'clocked_in_at', 'clocked_out_at', 'duration_seconds', 'overtime_seconds', 'edited_by_name', 'edited_at', 'schedule_pht_start', 'schedule_pht_end', 'approved_hours_per_week', 'start_date', 'trunc'],
      },
      {
        path: '/api/bot/v1/time-approvals',
        params: ['limit', 'cursor', 'fields', 'status', 'stage', 'user_id', 'If-None-Match'],
        cols: ['id', 'user_id', 'requester_name', 'timesheet_id', 'date', 'current_clock_in', 'current_clock_out', 'requested_clock_in', 'requested_clock_out', 'reason', 'document_name', 'has_document', 'status', 'stage', 'requested_at', 'supervisor_id', 'supervisor_name', 'supervisor_decision', 'supervisor_note', 'supervisor_decided_at', 'decided_by', 'decided_by_name', 'decided_at', 'decision_comment', 'trunc'],
      },
      {
        path: '/api/bot/v1/weekly-reports',
        params: ['limit', 'cursor', 'fields', 'week', 'user_id', 'submitted', 'If-None-Match'],
        cols: ['user_id', 'name', 'role', 'team', 'job_title', 'report_id', 'week_start', 'submitted_at', 'updated_at', 'client_engagements', 'risks', 'meetings', 'ideas', 'trunc'],
      },
      {
        path: '/api/bot/v1/recruiting/candidates',
        params: ['limit', 'cursor', 'fields', 'status', 'source', 'position_id', 'q', 'full', 'If-None-Match'],
        cols: ['id', 'application_code', 'full_name', 'email', 'phone', 'position', 'position_id', 'source', 'status', 'rating', 'notes', 'linkedin_url', 'location', 'website', 'summary', 'skills', 'experience', 'education', 'certifications', 'languages', 'parsed_at', 'assigned_to', 'created_by', 'is_public_talent', 'consent_status', 'created_at', 'updated_at', 'trunc'],
      },
      {
        path: '/api/bot/v1/recruiting/positions',
        params: ['limit', 'cursor', 'fields', 'is_open', 'placement_type', 'employment_type', 'q', 'If-None-Match'],
        cols: ['id', 'job_title', 'slug', 'location', 'job_description', 'is_open', 'placement_type', 'compensation', 'employment_type', 'openings', 'applicant_count', 'created_by', 'created_by_name', 'created_at', 'updated_at', 'trunc'],
      },
      {
        path: '/api/bot/v1/onboarding/onboarders',
        params: ['limit', 'cursor', 'fields', 'status', 'type', 'q', 'If-None-Match'],
        cols: ['id', 'candidate_id', 'user_id', 'full_name', 'personal_email', 'romega_email', 'phone', 'onboarder_type', 'role_title', 'team', 'direct_supervisor', 'direct_supervisor_id', 'onboarding_lead', 'onboarding_lead_id', 'status', 'start_date', 'sow_sent_at', 'sow_signed_at', 'onboarding_form_submitted_at', 'meeting_availability', 'session_date', 'session_status', 'day1_completed_count', 'day1_total_count', 'notes', 'created_at', 'updated_at', 'trunc'],
      },
      {
        path: '/api/bot/v1/sales/leads',
        params: ['limit', 'cursor', 'fields', 'stage', 'assigned_to', 'q', 'If-None-Match'],
        cols: ['id', 'name', 'email', 'company', 'stage', 'value', 'notes', 'assigned_to', 'assigned_to_name', 'created_at', 'updated_at', 'trunc'],
      },
      {
        path: '/api/bot/v1/pm/status-drafts',
        params: ['limit', 'cursor', 'fields', 'week_start', 'full', 'If-None-Match'],
        cols: ['id', 'week_start', 'stats', 'draft', 'model', 'tokens_in', 'tokens_out', 'generated_at', 'generated_by', 'trunc'],
      },
      {
        path: '/api/bot/v1/ceo/briefings',
        params: ['limit', 'cursor', 'fields', 'date', 'full', 'If-None-Match'],
        cols: ['id', 'date', 'stats', 'narrative', 'model', 'tokens_in', 'tokens_out', 'generated_at', 'generated_by', 'trunc'],
      },
      {
        path: '/api/bot/v1/marketing/content-drafts',
        params: ['limit', 'cursor', 'fields', 'source_type', 'q', 'full', 'If-None-Match'],
        cols: ['id', 'source_title', 'source_type', 'source_content', 'outputs', 'model', 'tokens_in', 'tokens_out', 'created_at', 'created_by', 'trunc'],
      },
      {
        path: '/api/bot/v1/research/posts',
        params: ['limit', 'cursor', 'fields', 'published', 'q', 'full', 'If-None-Match'],
        cols: ['id', 'title', 'slug', 'summary', 'cover_url', 'body', 'published', 'published_at', 'author_id', 'author_name', 'created_at', 'updated_at', 'trunc'],
      },
    ];

    for (const spec of phase2ListSpecs) {
      const op = contract.paths[spec.path].get;
      for (const paramName of spec.params) {
        expect(hasParam(op.parameters, paramName), `${spec.path} missing param ${paramName}`).toBe(true);
      }
      const res200 = op.responses['200'].content['application/json'];
      expect(res200.schema.$ref).toBe('#/components/schemas/ListResponse');
      expect(res200.example.data.cols).toEqual(spec.cols);
    }
  });

  // [AC-18 | AC-19 | SPEC-portal-api-phase2 | BR-003 | NFR-002]
  it('keeps examples neutral and never contains real credentials or excluded pay/secret fields', () => {
    const source = JSON.stringify(contract);
    expect(source.includes('bot-a')).toBe(true);
    expect(/rsb_live_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{43}/.test(source)).toBe(false);
    for (const forbidden of [
      'hourly_rate_usd',
      'contractor_payment_details',
      'password_hash',
      'key_hash',
      'consent_token',
      'onboarding_form_token_hash',
      'document_path',
      'from_photo_url',
      'google_meet_url',
      'consent_agreed_ip',
      'resume_url',
    ]) {
      expect(source.includes(forbidden)).toBe(false);
    }
  });
});