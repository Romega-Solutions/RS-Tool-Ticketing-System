import { botResourceRoute } from '@/lib/bot-api/auth';
import { comments } from '@/lib/bot-api/read';
import { createTaskComment } from '@/lib/bot-api/write';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const guarded = botResourceRoute({
  pattern: '/api/bot/v1/tasks/{id}/comments',
  get: { scope: 'tasks:read', handler: comments },
  post: { scope: 'portal:create', handler: createTaskComment },
});
export { guarded as GET, guarded as HEAD, guarded as OPTIONS, guarded as POST, guarded as PUT, guarded as PATCH, guarded as DELETE };
