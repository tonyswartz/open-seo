import { isGoogleRedirect } from "@/shared/google-serp-url";
import type { TerminalSearchCost } from "@/server/billing/searchCharges";
import { MAX_ORGANIC_DEPTH } from "@/shared/rank-tracking";
import { isSupportedLocationCode } from "@/shared/keyword-locations";
import type {
  RankCheckResult,
  SerpLiveItem,
} from "@/server/lib/dataforseo/serp";

/** A terminal receipt includes a cost only when the provider bills at completion. */
type RankCheckCost = TerminalSearchCost | { costUsd?: never };

export type RankCheckTaskOutcome =
  | { status: "pending" }
  | (RankCheckCost & {
      status: "failed";
      message: string;
      upstreamFailure: boolean;
    })
  | (RankCheckCost & { status: "completed"; result: RankCheckResult });

export function supportsCloroSerp(locationCode?: number, depth?: number) {
  return (
    (locationCode === undefined || isSupportedLocationCode(locationCode)) &&
    (depth === undefined || depth <= MAX_ORGANIC_DEPTH)
  );
}

export function clampSerpDepth(depth: number): number {
  return Math.min(MAX_ORGANIC_DEPTH, Math.max(10, depth));
}

const GOOGLE_GOTO_TIMEOUT_MS = 5_000;

/** Organic items a rank check keeps as the page's composition. */
const TOP_DOMAINS_PER_RESULT = 10;

const isOnDomain = (host: string, target: string) =>
  host === target || host.endsWith(`.${target}`);

// Fork: the page behind a goto link is only in its redirect. Read that without
// following it, and accept only the target's own site: Google can answer with a
// block page instead, and then the page stays unknown.
async function resolveGoogleGotoUrl(url: string, target: string) {
  try {
    const request = new URL(url);
    request.hostname = "www.google.com";
    const response = await fetch(request, {
      redirect: "manual",
      signal: AbortSignal.timeout(GOOGLE_GOTO_TIMEOUT_MS),
    });
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location) return null;
    const host = new URL(location).hostname.toLowerCase();
    return isOnDomain(host, target) ? location : null;
  } catch {
    return null;
  }
}

export async function buildRankCheckResult(
  input: { keywordId: string; keyword: string; targetDomain: string },
  items: SerpLiveItem[],
): Promise<RankCheckResult> {
  const target = input.targetDomain.toLowerCase();
  const organicMatch = items.find((item) => {
    if (item.type !== "organic" || item.domain == null) return false;
    return isOnDomain(item.domain.toLowerCase(), target);
  });
  const url = organicMatch?.url ?? null;

  return {
    keywordId: input.keywordId,
    keyword: input.keyword,
    // rank_group = position among organic results only (what users count as
    // "my ranking"). rank_absolute would also count SERP features (local
    // pack, PAA, AI overviews) and reads as worse than what users see.
    position: organicMatch
      ? (organicMatch.rank_group ?? organicMatch.rank_absolute ?? null)
      : null,
    url:
      url && isGoogleRedirect(url)
        ? await resolveGoogleGotoUrl(url, target)
        : url,
    serpFeatures: [...new Set(items.map((item) => item.type).filter(Boolean))],
    // Domains of the first ten organic results only. Deduplicating before
    // cutting at ten would reach past the first page whenever a domain
    // repeats, and how far the crawl went depends on where the target was
    // found, so the same page would get a different composition.
    topDomains: [
      ...new Set(
        items
          .filter((item) => item.type === "organic")
          .slice(0, TOP_DOMAINS_PER_RESULT)
          // A video or forum card's goto link has no site in its breadcrumb.
          .filter((item) => item.domain && item.domain !== "google.com")
          .map((item) =>
            (item.domain ?? "").toLowerCase().replace(/^www\./, ""),
          ),
      ),
    ],
  };
}
