import { canAccessAdmin } from '@/lib/rbac';
import { botRoute } from '@/lib/bot-api/auth';
import { adminOverview } from '@/lib/bot-api/read-portal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const guarded = botRoute('portal:read', adminOverview, '/api/bot/v1/admin/overview', v => canAccessAdmin(v.role));
export { guarded as GET, guarded as HEAD, guarded as OPTIONS, guarded as POST, guarded as PUT, guarded as PATCH, guarded as DELETE };
