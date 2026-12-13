import { botRoute } from '@/lib/bot-api/auth';
import { kpiSnapshot } from '@/lib/bot-api/read-portal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const guarded = botRoute('portal:read', kpiSnapshot, '/api/bot/v1/kpi/snapshot');
export { guarded as GET, guarded as HEAD, guarded as OPTIONS, guarded as POST, guarded as PUT, guarded as PATCH, guarded as DELETE };
