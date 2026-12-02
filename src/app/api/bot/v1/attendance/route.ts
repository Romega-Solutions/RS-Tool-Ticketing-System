import { botRoute } from '@/lib/bot-api/auth';
import { attendance } from '@/lib/bot-api/read-portal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const guarded = botRoute('portal:read', attendance, '/api/bot/v1/attendance');
export { guarded as GET, guarded as HEAD, guarded as OPTIONS, guarded as POST, guarded as PUT, guarded as PATCH, guarded as DELETE };
