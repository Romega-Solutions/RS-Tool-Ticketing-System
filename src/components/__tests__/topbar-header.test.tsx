import { readFileSync } from "node:fs";
import path from "node:path";
import type { ImgHTMLAttributes } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/image", () => ({
  default: ({
    priority: _priority,
    unoptimized: _unoptimized,
    alt = "",
    ...props
  }: ImgHTMLAttributes<HTMLImageElement> & {
    priority?: boolean;
    unoptimized?: boolean;
  }) => <img alt={alt} {...props} />,
}));

import { TopbarHeader } from "@/components/topbar-header";

describe("TopbarHeader", () => {
  it("renders the mobile md:hidden brand group with /images/rs-logo.svg with and without mobileNav", () => {
    const withoutNav = renderToStaticMarkup(
      <TopbarHeader firstName="Duane" dailyQuote={null} />,
    );
    const withNav = renderToStaticMarkup(
      <TopbarHeader
        firstName="Duane"
        dailyQuote={null}
        mobileNav={<button type="button">Menu</button>}
      />,
    );

    for (const html of [withoutNav, withNav]) {
      expect(html).toContain("flex min-w-0 items-center gap-1.5 md:hidden");
      expect(html).toContain('src="/images/rs-logo.svg"');
      expect(html).toContain('alt="Romega Solutions"');
      expect(html).toContain("h-5 w-auto object-contain min-[400px]:h-6");
    }

    expect(withNav).toContain(">Menu</button>");
    expect(withoutNav).not.toContain(">Menu</button>");
  });

  it("places Welcome back, {firstName} and dailyQuote inside the hidden md:flex tablet/desktop block", () => {
    const html = renderToStaticMarkup(
      <TopbarHeader
        firstName="Duane"
        dailyQuote={{ quote: "Focus on one task at a time.", author: "Marcus" }}
      />,
    );

    expect(html).toContain("hidden min-w-[min(100%,14rem)] flex-1 items-center gap-3 md:flex");
    expect(html).toContain("<h2");
    expect(html).toContain("truncate whitespace-nowrap");
    expect(html).toContain("Welcome back, Duane");
    expect(html).toContain("“Focus on one task at a time.” — Marcus");
  });

  it("omits @container stacking context on header and applies min-[1104px]:flex on liveClock", () => {
    const html = renderToStaticMarkup(
      <TopbarHeader
        firstName="Duane"
        dailyQuote={{ quote: "Focus on one task at a time.", author: null }}
        liveClock={<span data-testid="clock">10:05:45 PM</span>}
      />,
    );

    expect(html).not.toContain("@container");
    expect(html).toContain("min-[1144px]:px-8");
    expect(html).toContain("min-[1104px]:flex");
    expect(html).toContain("10:05:45 PM");
  });

  it("renders daily quote without author dash when author is null or omitted", () => {
    const htmlNullAuthor = renderToStaticMarkup(
      <TopbarHeader
        firstName="Duane"
        dailyQuote={{ quote: "Consistency is stronger than strain.", author: null }}
      />,
    );
    const htmlNoAuthor = renderToStaticMarkup(
      <TopbarHeader
        firstName="Duane"
        dailyQuote={{ quote: "Consistency is stronger than strain." }}
      />,
    );

    expect(htmlNullAuthor).toContain("“Consistency is stronger than strain.”");
    expect(htmlNullAuthor).not.toContain(" — ");
    expect(htmlNoAuthor).toContain("“Consistency is stronger than strain.”");
    expect(htmlNoAuthor).not.toContain(" — ");
  });

  it("omits the quote paragraph when dailyQuote is null or blank", () => {
    const htmlNull = renderToStaticMarkup(
      <TopbarHeader firstName="Duane" dailyQuote={null} />,
    );
    const htmlBlank = renderToStaticMarkup(
      <TopbarHeader firstName="Duane" dailyQuote={{ quote: "   ", author: "Anon" }} />,
    );

    expect(htmlNull).not.toContain("<p");
    expect(htmlBlank).not.toContain("<p");
  });

  it("renders actions inside the responsive wrap-safe pill and omits empty toolbar wrappers", () => {
    const withActions = renderToStaticMarkup(
      <TopbarHeader
        firstName="Duane"
        dailyQuote={null}
        liveClock={<span>10:05:45 PM</span>}
        actions={
          <>
            <button type="button">Alerts</button>
            <button type="button">Clock In</button>
          </>
        }
      />,
    );
    const withoutToolbar = renderToStaticMarkup(
      <TopbarHeader firstName="Duane" dailyQuote={null} />,
    );

    expect(withActions).toContain("flex max-w-full flex-wrap items-center gap-1 rounded-2xl");
    expect(withActions).toContain("min-[380px]:flex-nowrap");
    expect(withActions).toContain(">Alerts</button>");
    expect(withActions).toContain(">Clock In</button>");
    expect(withoutToolbar).not.toContain("min-[1104px]:flex");
    expect(withoutToolbar).not.toContain("ml-auto");
  });

  it("falls back to User for empty firstName and preserves long firstName for CSS truncation", () => {
    const emptyHtml = renderToStaticMarkup(
      <TopbarHeader firstName="   " dailyQuote={null} />,
    );
    const longName = "Alexandros-Maximilian-Bartholomew";
    const longHtml = renderToStaticMarkup(
      <TopbarHeader firstName={longName} dailyQuote={null} />,
    );

    expect(emptyHtml).toContain("Welcome back, User");
    expect(longHtml).toContain(`Welcome back, ${longName}`);
    expect(longHtml).toContain("truncate whitespace-nowrap");
  });

  it("is wired into vitest.config.ts, app layout, and WhoIsInPanel", () => {
    const vitestConfigPath = path.resolve(process.cwd(), "vitest.config.ts");
    const layoutPath = path.resolve(process.cwd(), "src/app/(app)/layout.tsx");
    const whoIsInPath = path.resolve(process.cwd(), "src/components/who-is-in-panel.tsx");
    const vitestConfig = readFileSync(vitestConfigPath, "utf8");
    const layoutSource = readFileSync(layoutPath, "utf8");
    const whoIsInSource = readFileSync(whoIsInPath, "utf8");

    expect(vitestConfig).toContain("src/components/__tests__/**/*.test.tsx");
    expect(layoutSource).toContain("TopbarHeader");
    expect(whoIsInSource).toContain('aria-label="Who\'s In"');
    expect(whoIsInSource).toContain('title="Who\'s In"');
    expect(whoIsInSource).toContain('<span className="hidden sm:inline">Who&apos;s In</span>');
  });
});
