import { botResourceRoute } from '@/lib/bot-api/auth';
import { task } from '@/lib/bot-api/read';
import { deleteTask, updateTask } from '@/lib/bot-api/write';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const guarded = botResourceRoute({
  pattern: '/api/bot/v1/tasks/{id}',
  get: { scope: 'tasks:read', handler: task },
  patch: { scope: 'portal:update', handler: updateTask },
  delete: { scope: 'portal:delete', handler: deleteTask },
});
export { guarded as GET, guarded as HEAD, guarded as OPTIONS, guarded as POST, guarded as PUT, guarded as PATCH, guarded as DELETE };
