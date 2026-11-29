import Image from "next/image";
import type { ReactNode } from "react";

export interface TopbarQuote {
  quote: string;
  author?: string | null;
}

export interface TopbarHeaderProps {
  firstName: string;
  dailyQuote: TopbarQuote | null;
  mobileNav?: ReactNode;
  liveClock?: ReactNode;
  actions?: ReactNode;
}

export function TopbarHeader({
  firstName,
  dailyQuote,
  mobileNav,
  liveClock,
  actions,
}: TopbarHeaderProps) {
  const displayFirstName = firstName.trim() || "User";
  const quoteText = dailyQuote?.quote?.trim() ?? "";

  return (
    <header className="shrink-0 border-b border-slate-200/80 bg-white px-3 py-2.5 sm:px-6 md:py-3 min-[1144px]:px-8 min-[1144px]:py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2 md:gap-x-4 md:gap-y-2.5">
        <div className="flex min-w-0 items-center gap-1.5 md:hidden">
          {mobileNav ? <div className="shrink-0">{mobileNav}</div> : null}
          <Image
            src="/images/rs-logo.svg"
            alt="Romega Solutions"
            width={108}
            height={30}
            className="h-5 w-auto object-contain min-[400px]:h-6"
            style={{ width: "auto" }}
            priority
            unoptimized
          />
        </div>

        <div className="hidden min-w-[min(100%,14rem)] flex-1 items-center gap-3 md:flex">
          <div className="min-w-0 flex-1">
            <h2 className="truncate whitespace-nowrap font-serif text-lg font-bold tracking-tight text-slate-900 sm:text-xl">
              Welcome back, {displayFirstName}
            </h2>
            {quoteText ? (
              <p className="mt-0.5 truncate text-xs italic text-slate-400">
                &ldquo;{quoteText}&rdquo;
                {dailyQuote?.author ? ` — ${dailyQuote.author}` : ""}
              </p>
            ) : null}
          </div>
        </div>

        {(liveClock || actions) ? (
          <div className="ml-auto flex max-w-full shrink-0 items-center gap-2 sm:gap-3">
            {liveClock ? (
              <div className="hidden shrink-0 items-center rounded-2xl border border-slate-200/80 bg-white/80 px-3 py-2 text-slate-500 shadow-[0_1px_2px_rgba(15,23,42,0.04)] min-[1104px]:flex">
                {liveClock}
              </div>
            ) : null}
            {actions ? (
              <div className="flex max-w-full flex-wrap items-center gap-1 rounded-2xl border border-slate-200/80 bg-slate-50/70 px-1.5 py-1 shadow-[0_1px_2px_rgba(15,23,42,0.04)] min-[380px]:flex-nowrap sm:gap-2 sm:px-3 sm:py-1.5">
                {actions}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </header>
  );
}
