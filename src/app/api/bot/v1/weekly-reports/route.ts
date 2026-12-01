import { botRoute } from '@/lib/bot-api/auth';
import { weeklyReports } from '@/lib/bot-api/read-portal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const guarded = botRoute('portal:read', weeklyReports, '/api/bot/v1/weekly-reports', v => v.canAccessWeeklyReports);
export { guarded as GET, guarded as HEAD, guarded as OPTIONS, guarded as POST, guarded as PUT, guarded as PATCH, guarded as DELETE };
