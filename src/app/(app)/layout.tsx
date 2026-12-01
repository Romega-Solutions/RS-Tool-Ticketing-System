import { ReactNode } from "react";
import { AppSidebar, MobileNav } from "@/components/app-sidebar";
import { getSessionResult } from "@/lib/session";
import { hasSupabaseConfig } from "@/lib/supabase/config";
import { canAccessPath, defaultLandingPath, canAccessAdmin, canSeeTimeApprovals } from "@/lib/rbac";
import { hasDirectReports } from "@/lib/time-approvals-server";
import { getUserPhotoResolver } from "@/lib/storage";
import { hasIncompleteHardCourse, isPathExemptFromHardEnforcement } from "@/lib/lms-enforcement";
import { ClockWidget } from "@/components/clock-widget";
import { LiveClock } from "@/components/live-clock";
import { WhoIsInPanel } from "@/components/who-is-in-panel";
import { NotificationBell } from "@/components/notification-bell.client";
import { TopbarHeader } from "@/components/topbar-header";
import { FloatingGuide } from "@/components/guide/floating-guide.client";
import { NavProgress } from "@/components/nav-progress.client";
import { redirect } from "next/navigation";
import { headers } from "next/headers";
import ViewTab from "@/components/view-tab";
import { PreviewRoleSwitcher } from "@/components/preview-role-switcher.client";
import { isPreviewRoleSwitcherEnabled, previewRoleForEmail } from "@/lib/preview-role-switcher";

const MEDITATION_NOTES = [
  "Pause for one full breath before your next task. A calmer start usually creates a clearer outcome.",
  "You do not need to solve the whole week at once. Finish the next right thing with steady attention.",
  "Let your shoulders drop, unclench your jaw, and return to the work in front of you.",
  "Progress feels lighter when your mind is not arguing with the present moment.",
  "Even on a busy day, a quiet minute can reset your thinking more than rushing can.",
  "Your pace does not need to be frantic to be effective. Consistency is stronger than strain.",
];

async function getDailyQuote(seed: number) {
  try {
    const res = await fetch('https://zenquotes.io/api/random', { next: { revalidate: 21600 } });
    if (res.ok) {
      const data = await res.json() as Array<{ q?: string; a?: string }>;
      const q = data[0];
      if (q?.q && q?.a) return { text: q.q, author: q.a };
    }
  } catch { /* fall back */ }
  return { text: MEDITATION_NOTES[seed % MEDITATION_NOTES.length], author: null };
}

export default async function AppLayout({ children }: { children: ReactNode }) {
  const result = await getSessionResult();
  const session = result.user;

  const isView = session?.impersonatedBy != null

  if (!session) {
    if (!hasSupabaseConfig()) redirect('/login');

    // getSessionResult() already disambiguates why the session came back
    // empty — reusing its (timeout-bounded) result instead of re-running our
    // own unguarded Supabase calls here avoids hanging a second time on the
    // same slow auth endpoint just to render this redirect.
    switch (result.reason) {
      case 'no_row':
        // Supabase auth OK but no public.users row — accounts are admin-created.
        redirect('/login?error=not_allowed');
      case 'inactive':
        redirect('/login?stale=1&reason=inactive');
      case 'timeout':
        redirect('/login?stale=1&reason=timeout');
      default:
        redirect('/login');
    }
  }

  const headersList = await headers();
  const pathname = headersList.get('x-pathname') ?? '';
  if (pathname && !canAccessPath(pathname, session.role, session.toolAccess)) {
    redirect(defaultLandingPath(session.role));
  }

  // Hard enforcement: an onboarding user with an incomplete hard course gets
  // redirected to that course's page until done. Admins and regularized
  // staff (is_onboarding=0) are unaffected. /learning, /login, /logout,
  // /profile, and /api/* are always allowed.
  if (!isPathExemptFromHardEnforcement(pathname)) {
    const block = await hasIncompleteHardCourse({
      userId:       session.id,
      role:         session.role,
      team:         session.team,
      isOnboarding: session.isOnboarding,
    });
    if (block) {
      redirect(`/learning/${block.courseId}`);
    }
  }

  const firstName = session.name.trim().split(" ")[0] || "User";
  const quoteSeed = new Date().getDate() + (session.id ?? 0);
  const quote = await getDailyQuote(quoteSeed);
  const myPhotoUrl = (await getUserPhotoResolver())({ name: session.name, email: session.email });
  // Time Approvals: admins, plus anyone with people reporting to them.
  const showTimeApprovals = canSeeTimeApprovals(
    session.role,
    session.role !== 'admin' && await hasDirectReports(session.id),
  );

  return (
    <div>
        {isView && (
            <ViewTab userName={session.name} />
        )}
      
      <div className="flex h-screen bg-(--rs-primary-50) overflow-hidden text-(--rs-neutral-grey-900)">
        <NavProgress />
        <AppSidebar role={session.role} userName={session.name} team={session.team} toolAccess={session.toolAccess} photoUrl={myPhotoUrl} showTimeApprovals={showTimeApprovals} />
        <main className="flex-1 min-w-0 flex flex-col h-full overflow-hidden w-full">
          <TopbarHeader
            firstName={firstName}
            dailyQuote={{ quote: quote.text, author: quote.author }}
            mobileNav={
              <MobileNav
                role={session.role}
                toolAccess={session.toolAccess}
                showTimeApprovals={showTimeApprovals}
              />
            }
            liveClock={<LiveClock />}
            actions={
              <>
                <NotificationBell />
                <WhoIsInPanel currentUserId={session.id} isAdmin={session.role === 'admin'} />
                <ClockWidget variant="topbar" />
              </>
            }
          />
          <div className="flex-1 overflow-y-auto p-4 md:p-8">
            {/* Full-width content: fills large monitors (no centered max-width cap).
                Individual pages keep their own max-w-* for forms/prose readability. */}
            <div className="w-full">
              {children}
            </div>
          </div>
        </main>
        <FloatingGuide isAdmin={canAccessAdmin(session.role)} />
      </div>
      {/* Preview deployments only: every guard is re-checked server-side here
          and again by /api/preview/switch-role. Hidden while an admin is
          using the regular view-as, which stays unchanged. */}
      {!isView && isPreviewRoleSwitcherEnabled() && (
        <PreviewRoleSwitcher variant="app" currentRole={previewRoleForEmail(session.email)} />
      )}
    </div>
  );
}
