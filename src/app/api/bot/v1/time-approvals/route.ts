import { botRoute } from '@/lib/bot-api/auth';
import { timeApprovals } from '@/lib/bot-api/read-portal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const guarded = botRoute('portal:read', timeApprovals, '/api/bot/v1/time-approvals', v => v.canSeeTimeApprovals);
export { guarded as GET, guarded as HEAD, guarded as OPTIONS, guarded as POST, guarded as PUT, guarded as PATCH, guarded as DELETE };
