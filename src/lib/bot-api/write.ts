import { z } from 'zod';
import { isRichTextEmpty, sanitizeRichText } from '@/lib/sanitize';
import { toPlainText } from '@/lib/mentions';
import type { WriteContext, WriteResult } from './auth';
import { ApiError, invalid, missing, text, unavailable, utcTimestamp } from './format';
import { checked, checkedRows, nested, type Row } from './read';

const PRIORITIES = ['none', 'urgent', 'high', 'medium', 'low'] as const;

const positiveIntId = z
  .number()
  .int()
  .min(1)
  .max(2147483647);

const positiveStringId = z
  .string()
  .regex(/^[1-9]\d*$/)
  .refine((v) => Number.isSafeInteger(Number(v)) && Number(v) <= 2147483647)
  .transform(Number);

const noNullChars = (value: string) => !value.includes('\u0000');

const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const [year, month, day] = value.split('-').map(Number);
    const probe = new Date(Date.UTC(year, month - 1, day));
    return (
      probe.getUTCFullYear() === year &&
      probe.getUTCMonth() === month - 1 &&
      probe.getUTCDate() === day
    );
  });

const createTaskSchema = z.object({
  project_id: positiveIntId,
  name: z.string().trim().min(1).max(500).refine(noNullChars),
  description: z.string().max(100000).refine(noNullChars).nullable().optional(),
  state_id: positiveIntId.optional(),
  priority: z.enum(PRIORITIES).optional(),
  due: isoDateSchema.nullable().optional(),
  target_date: isoDateSchema.nullable().optional(),
  assignee_ids: z.array(positiveIntId).max(100).optional(),
}).strict();

const updateTaskSchema = z.object({
  name: z.string().trim().min(1).max(500).refine(noNullChars).optional(),
  description: z.string().max(100000).refine(noNullChars).nullable().optional(),
  state_id: positiveIntId.optional(),
  priority: z.enum(PRIORITIES).optional(),
  due: isoDateSchema.nullable().optional(),
  target_date: isoDateSchema.nullable().optional(),
  assignee_ids: z.array(positiveIntId).max(100).optional(),
}).strict();

const createCommentSchema = z.object({
  body: z.string().min(1).max(50000).refine(noNullChars),
  parent_id: positiveIntId.nullable().optional(),
}).strict();

function parseJsonBody<T extends z.ZodType>(rawBody: string, schema: T): z.infer<T> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw invalid();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalid();
  }
  const res = schema.safeParse(parsed);
  if (!res.success) {
    throw invalid();
  }
  return res.data;
}

function parseParamId(raw: string | undefined): number {
  const res = positiveStringId.safeParse(raw ?? '');
  if (!res.success) throw invalid();
  return res.data;
}

function sanitizeOptionalDescription(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const cleaned = sanitizeRichText(raw);
  return isRichTextEmpty(cleaned) ? null : cleaned;
}

async function validateProjectAssignees(
  c: WriteContext,
  projectId: number,
  assigneeIds: number[],
): Promise<number[]> {
  const uniqueIds = [...new Set(assigneeIds)];
  if (uniqueIds.length === 0) return [];

  const [membersRes, usersRes] = await Promise.all([
    c.db
      .from('project_members')
      .select('user_id')
      .eq('project_id', projectId)
      .in('user_id', uniqueIds),
    c.db
      .from('users')
      .select('id, is_active')
      .in('id', uniqueIds)
      .eq('is_active', 1),
  ]);

  const memberRows = checkedRows(membersRes);
  const activeUserRows = checkedRows(usersRes);

  const memberSet = new Set(memberRows.map((r) => Number(r.user_id)));
  const activeSet = new Set(activeUserRows.map((r) => Number(r.id)));

  for (const uid of uniqueIds) {
    if (!memberSet.has(uid) || !activeSet.has(uid)) {
      throw invalid();
    }
  }
  return uniqueIds;
}

async function buildTaskWritePayload(
  c: WriteContext,
  taskId: number,
  fallbackNowIso: string,
): Promise<Record<string, unknown>> {
  const itemRow = checked(
    await c.db
      .from('bot_api_work_items')
      .select('id,project_id,sequence_id,name,description,priority,state_id,target_date,updated_at_ts,project_states(project_id,name)')
      .eq('id', taskId)
      .maybeSingle(),
  ) as Row | null;

  if (!itemRow) throw unavailable();

  const assigneesRows = checkedRows(
    await c.db
      .from('work_item_assignees')
      .select('id,user_id,users(id,name)')
      .eq('work_item_id', taskId)
      .order('id')
      .limit(101),
  );

  const name = text(itemRow.name);
  const joinedState = nested(itemRow.project_states);
  const state = text(Number(joinedState.project_id) === Number(itemRow.project_id) ? joinedState.name : '');
  const desc = text(itemRow.description ?? '', 1500);
  let trunc = name.trunc || state.trunc || desc.trunc;

  const safeAssignees = assigneesRows.slice(0, 100).map((a) => {
    const uName = text(nested(a.users).name);
    trunc ||= uName.trunc;
    return { id: a.user_id, name: uName.value };
  });

  const upd = typeof itemRow.updated_at_ts === 'string'
    ? utcTimestamp(itemRow.updated_at_ts)
    : utcTimestamp(fallbackNowIso);

  return {
    id: itemRow.id,
    project_id: itemRow.project_id,
    sequence: itemRow.sequence_id,
    name: name.value,
    state_id: itemRow.state_id ?? null,
    state: state.value,
    pri: PRIORITIES.includes(itemRow.priority as (typeof PRIORITIES)[number]) ? itemRow.priority : 'none',
    due: typeof itemRow.target_date === 'string' && isoDateSchema.safeParse(itemRow.target_date).success
      ? itemRow.target_date
      : null,
    desc: desc.value,
    assignees: safeAssignees,
    upd,
    trunc,
  };
}

export async function createTask(c: WriteContext): Promise<WriteResult> {
  const input = parseJsonBody(c.rawBody, createTaskSchema);
  if (input.due !== undefined && input.target_date !== undefined && input.due !== input.target_date) {
    throw invalid();
  }
  const resolvedDue = input.due !== undefined ? input.due : (input.target_date ?? null);

  if (!c.writableProjectIds.includes(input.project_id)) {
    throw new ApiError(403, 'project_forbidden', 'Write access denied for this project');
  }

  const projectRow = checked(
    await c.db
      .from('projects')
      .select('id, next_sequence, archived')
      .eq('id', input.project_id)
      .eq('archived', 0)
      .maybeSingle(),
  ) as Row | null;
  if (!projectRow) throw missing();

  let stateRow: Row | null = null;
  if (input.state_id !== undefined) {
    stateRow = checked(
      await c.db
        .from('project_states')
        .select('id, group')
        .eq('id', input.state_id)
        .eq('project_id', input.project_id)
        .maybeSingle(),
    ) as Row | null;
    if (!stateRow) throw invalid();
  } else {
    const defaultStates = checkedRows(
      await c.db
        .from('project_states')
        .select('id, group')
        .eq('project_id', input.project_id)
        .order('sequence')
        .order('id')
        .limit(1),
    );
    stateRow = defaultStates[0] ?? null;
  }

  const assigneeIds = input.assignee_ids !== undefined
    ? await validateProjectAssignees(c, input.project_id, input.assignee_ids)
    : [];

  const cleanDesc = sanitizeOptionalDescription(input.description);
  const nowIso = new Date().toISOString();
  const completedAt = stateRow && String(stateRow.group) === 'completed' ? nowIso : null;
  const seq = Number(projectRow.next_sequence ?? 1);

  const inserted = checked(
    await c.db
      .from('work_items')
      .insert({
        project_id: input.project_id,
        sequence_id: seq,
        name: input.name,
        description: cleanDesc,
        priority: input.priority ?? 'none',
        state_id: stateRow ? Number(stateRow.id) : null,
        target_date: resolvedDue,
        completed_at: completedAt,
        created_by: c.visibility.userId,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select('id')
      .single(),
  ) as Row | null;
  if (!inserted || !Number.isSafeInteger(Number(inserted.id))) throw unavailable();

  const taskId = Number(inserted.id);

  checked(
    await c.db
      .from('projects')
      .update({ next_sequence: seq + 1 })
      .eq('id', input.project_id),
  );

  if (assigneeIds.length > 0) {
    checked(
      await c.db
        .from('work_item_assignees')
        .insert(assigneeIds.map((uid) => ({ work_item_id: taskId, user_id: uid }))),
    );
  }

  checked(
    await c.db
      .from('work_item_activity')
      .insert({
        work_item_id: taskId,
        actor_id: c.visibility.userId,
        action: 'created',
        from_value: null,
        to_value: input.name,
        created_at: nowIso,
      }),
  );

  const data = await buildTaskWritePayload(c, taskId, nowIso);
  return {
    status: 201,
    data,
    untrusted: ['name', 'state', 'desc', 'assignees'],
    taskId,
    resourceId: taskId,
  };
}

export async function updateTask(c: WriteContext): Promise<WriteResult> {
  const taskId = parseParamId(c.params.id);
  const input = parseJsonBody(c.rawBody, updateTaskSchema);

  if (input.due !== undefined && input.target_date !== undefined && input.due !== input.target_date) {
    throw invalid();
  }
  const hasDue = input.due !== undefined || input.target_date !== undefined;
  const resolvedDue = input.due !== undefined ? input.due : input.target_date;

  const hasAnyField =
    input.name !== undefined ||
    input.description !== undefined ||
    input.state_id !== undefined ||
    input.priority !== undefined ||
    hasDue ||
    input.assignee_ids !== undefined;
  if (!hasAnyField) throw invalid();

  const before = checked(
    await c.db
      .from('work_items')
      .select('id, project_id, name, description, priority, state_id, target_date, archived, projects!inner(archived)')
      .eq('id', taskId)
      .maybeSingle(),
  ) as Row | null;

  if (
    !before ||
    Number(before.archived) !== 0 ||
    Number(nested(before.projects).archived) !== 0 ||
    !c.writableProjectIds.includes(Number(before.project_id))
  ) {
    throw missing();
  }

  const projectId = Number(before.project_id);
  const nowIso = new Date().toISOString();
  const updateFields: Record<string, unknown> = { updated_at: nowIso };

  if (input.name !== undefined) updateFields.name = input.name;
  if (input.priority !== undefined) updateFields.priority = input.priority;
  if (input.description !== undefined) {
    updateFields.description = sanitizeOptionalDescription(input.description);
  }
  if (hasDue) {
    updateFields.target_date = resolvedDue ?? null;
  }

  let nextStateGroup: string | null = null;
  if (input.state_id !== undefined) {
    const stateRow = checked(
      await c.db
        .from('project_states')
        .select('id, group')
        .eq('id', input.state_id)
        .eq('project_id', projectId)
        .maybeSingle(),
    ) as Row | null;
    if (!stateRow) throw invalid();
    updateFields.state_id = Number(stateRow.id);
    nextStateGroup = String(stateRow.group);
    updateFields.completed_at = nextStateGroup === 'completed' ? nowIso : null;
  }

  let nextAssigneeIds: number[] | undefined;
  let prevAssigneeIds: number[] = [];
  if (input.assignee_ids !== undefined) {
    nextAssigneeIds = await validateProjectAssignees(c, projectId, input.assignee_ids);
    const prevRows = checkedRows(
      await c.db
        .from('work_item_assignees')
        .select('user_id')
        .eq('work_item_id', taskId),
    );
    prevAssigneeIds = prevRows.map((r) => Number(r.user_id));
  }

  checked(
    await c.db
      .from('work_items')
      .update(updateFields)
      .eq('id', taskId)
      .eq('project_id', projectId)
      .eq('archived', 0),
  );

  if (nextAssigneeIds !== undefined) {
    checked(await c.db.from('work_item_assignees').delete().eq('work_item_id', taskId));
    if (nextAssigneeIds.length > 0) {
      checked(
        await c.db
          .from('work_item_assignees')
          .insert(nextAssigneeIds.map((uid) => ({ work_item_id: taskId, user_id: uid }))),
      );
    }
  }

  const activityRows: Array<Record<string, unknown>> = [];
  if (input.state_id !== undefined && Number(before.state_id ?? 0) !== input.state_id) {
    activityRows.push({
      work_item_id: taskId,
      actor_id: c.visibility.userId,
      action: 'state_changed',
      from_value: before.state_id != null ? String(before.state_id) : null,
      to_value: String(input.state_id),
      created_at: nowIso,
    });
  }
  const nonStateEdited =
    (input.name !== undefined && input.name !== before.name) ||
    (input.priority !== undefined && input.priority !== before.priority) ||
    (hasDue && (resolvedDue ?? null) !== (before.target_date ?? null)) ||
    (input.description !== undefined);
  if (nonStateEdited) {
    activityRows.push({
      work_item_id: taskId,
      actor_id: c.visibility.userId,
      action: 'edited',
      from_value: null,
      to_value: null,
      created_at: nowIso,
    });
  }
  if (nextAssigneeIds !== undefined) {
    const prevSet = new Set(prevAssigneeIds);
    const nextSet = new Set(nextAssigneeIds);
    for (const uid of nextAssigneeIds) {
      if (!prevSet.has(uid)) {
        activityRows.push({
          work_item_id: taskId,
          actor_id: c.visibility.userId,
          action: 'assigned',
          from_value: null,
          to_value: String(uid),
          created_at: nowIso,
        });
      }
    }
    for (const uid of prevAssigneeIds) {
      if (!nextSet.has(uid)) {
        activityRows.push({
          work_item_id: taskId,
          actor_id: c.visibility.userId,
          action: 'unassigned',
          from_value: String(uid),
          to_value: null,
          created_at: nowIso,
        });
      }
    }
  }
  if (activityRows.length > 0) {
    checked(await c.db.from('work_item_activity').insert(activityRows));
  }

  const data = await buildTaskWritePayload(c, taskId, nowIso);
  return {
    status: 200,
    data,
    untrusted: ['name', 'state', 'desc', 'assignees'],
    taskId,
    resourceId: taskId,
  };
}

export async function deleteTask(c: WriteContext): Promise<WriteResult> {
  const taskId = parseParamId(c.params.id);

  const existing = checked(
    await c.db
      .from('work_items')
      .select('id, project_id, archived, projects!inner(archived)')
      .eq('id', taskId)
      .maybeSingle(),
  ) as Row | null;

  if (
    !existing ||
    Number(existing.archived) !== 0 ||
    Number(nested(existing.projects).archived) !== 0 ||
    !c.writableProjectIds.includes(Number(existing.project_id))
  ) {
    throw missing();
  }

  const projectId = Number(existing.project_id);
  const nowIso = new Date().toISOString();

  checked(
    await c.db
      .from('work_items')
      .update({ archived: 1, archived_at: nowIso, updated_at: nowIso })
      .eq('id', taskId)
      .eq('project_id', projectId)
      .eq('archived', 0),
  );

  checked(
    await c.db
      .from('work_item_activity')
      .insert({
        work_item_id: taskId,
        actor_id: c.visibility.userId,
        action: 'archived',
        from_value: null,
        to_value: null,
        created_at: nowIso,
      }),
  );

  return {
    status: 200,
    data: {
      id: taskId,
      project_id: projectId,
      archived: true,
      archived_at: nowIso,
    },
    untrusted: [],
    taskId,
    resourceId: taskId,
  };
}

export async function createTaskComment(c: WriteContext): Promise<WriteResult> {
  const taskId = parseParamId(c.params.id);
  const input = parseJsonBody(c.rawBody, createCommentSchema);

  const taskRow = checked(
    await c.db
      .from('work_items')
      .select('id, project_id, archived, projects!inner(archived)')
      .eq('id', taskId)
      .maybeSingle(),
  ) as Row | null;

  if (
    !taskRow ||
    Number(taskRow.archived) !== 0 ||
    Number(nested(taskRow.projects).archived) !== 0 ||
    !c.writableProjectIds.includes(Number(taskRow.project_id))
  ) {
    throw missing();
  }

  const parentId = input.parent_id ?? null;
  if (parentId !== null) {
    const parentRow = checked(
      await c.db
        .from('work_item_comments')
        .select('id, work_item_id, parent_id, deleted_at')
        .eq('id', parentId)
        .maybeSingle(),
    ) as Row | null;
    if (
      !parentRow ||
      Number(parentRow.work_item_id) !== taskId ||
      parentRow.deleted_at != null ||
      parentRow.parent_id != null
    ) {
      throw invalid();
    }
  }

  const cleanHtml = sanitizeRichText(input.body);
  if (isRichTextEmpty(cleanHtml)) throw invalid();

  const nowIso = new Date().toISOString();
  const inserted = checked(
    await c.db
      .from('work_item_comments')
      .insert({
        work_item_id: taskId,
        author_id: c.visibility.userId,
        parent_id: parentId,
        body: cleanHtml,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .select('id')
      .single(),
  ) as Row | null;
  if (!inserted || !Number.isSafeInteger(Number(inserted.id))) throw unavailable();

  const commentId = Number(inserted.id);
  const plain = toPlainText(cleanHtml);

  checked(
    await c.db
      .from('work_item_activity')
      .insert({
        work_item_id: taskId,
        actor_id: c.visibility.userId,
        action: 'commented',
        from_value: null,
        to_value: plain.slice(0, 80),
        created_at: nowIso,
      }),
  );

  const authorClean = text(c.visibility.name);
  const bodyClean = text(cleanHtml);
  const createdTs = utcTimestamp(nowIso);

  return {
    status: 201,
    data: {
      id: commentId,
      work_item_id: taskId,
      parent_id: parentId,
      author_id: c.visibility.userId,
      author_name: authorClean.value,
      body: bodyClean.value,
      created_at: createdTs,
      updated_at: createdTs,
      trunc: authorClean.trunc || bodyClean.trunc,
    },
    untrusted: ['author_name', 'body'],
    taskId,
    resourceId: commentId,
  };
}
