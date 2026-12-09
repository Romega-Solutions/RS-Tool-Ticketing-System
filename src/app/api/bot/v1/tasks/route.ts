import { botResourceRoute } from '@/lib/bot-api/auth';
import { tasks } from '@/lib/bot-api/read';
import { createTask } from '@/lib/bot-api/write';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const guarded = botResourceRoute({
  pattern: '/api/bot/v1/tasks',
  get: { scope: 'tasks:read', handler: tasks },
  post: { scope: 'portal:create', handler: createTask },
});
export { guarded as GET, guarded as HEAD, guarded as OPTIONS, guarded as POST, guarded as PUT, guarded as PATCH, guarded as DELETE };
