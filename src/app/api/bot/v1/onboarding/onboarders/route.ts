import { hasToolAccess } from '@/lib/rbac';
import { botRoute } from '@/lib/bot-api/auth';
import { onboardingOnboarders } from '@/lib/bot-api/read-portal';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const guarded = botRoute('portal:read', onboardingOnboarders, '/api/bot/v1/onboarding/onboarders', v => hasToolAccess('onboarding', v.role, v.toolAccess));
export { guarded as GET, guarded as HEAD, guarded as OPTIONS, guarded as POST, guarded as PUT, guarded as PATCH, guarded as DELETE };
