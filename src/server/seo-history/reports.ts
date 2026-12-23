import { z } from "zod";
import { Ga4ReportingService } from "@/server/features/ga4/services/Ga4ReportingService";
import { LocalServicesReportingService } from "@/server/features/google-ads/services/LocalServicesReportingService";
import {
  GSC_API_MAX_ROW_LIMIT,
  GSC_DEFAULT_ROW_LIMIT,
  GSC_DIMENSIONS,
  GSC_FILTER_OPERATORS,
} from "@/server/features/gsc/searchAnalytics";
import { GscService } from "@/server/features/gsc/services/GscService";
import { RankTrackingService } from "@/server/features/rank-tracking/services/RankTrackingService";
import {
  AnalyticsErrorCode,
  AnalyticsReportError,
} from "@/server/lib/analyticsErrors";
import {
  GscApiError,
  GscNotConnectedError,
  GscTokenError,
} from "@/server/lib/gscErrors";

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const dateRangeShape = {
  startDate: dateSchema.optional(),
  endDate: dateSchema.optional(),
};

const analyticsSchema = z.object({
  ...dateRangeShape,
  report: z.enum([
    "traffic_acquisition",
    "key_events",
    "page_performance",
    "landing_pages",
    "audience_breakdown",
  ]),
  channel: z.enum(["organic_search", "all"]).default("all"),
  // Each report reads only its own breakdown.
  acquisitionBreakdown: z
    .enum(["channel_group", "source_medium", "campaign"])
    .optional(),
  breakdown: z.enum(["event", "event_and_landing_page"]).optional(),
  audienceBreakdown: z
    .enum(["device", "country", "new_vs_returning"])
    .optional(),
  comparePreviousPeriod: z.stringbool().optional(),
  limit: z.coerce.number().int().min(1).max(1_000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const searchConsoleSchema = z.object({
  ...dateRangeShape,
  dimensions: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(z.enum(GSC_DIMENSIONS)).min(1).max(4))
    .optional(),
  filters: z
    .string()
    .transform((value, ctx): unknown => {
      try {
        return JSON.parse(value);
      } catch {
        ctx.addIssue({ code: "custom", message: "must be JSON" });
        return z.NEVER;
      }
    })
    .pipe(
      z
        .array(
          z.object({
            dimension: z.enum(GSC_DIMENSIONS),
            operator: z.enum(GSC_FILTER_OPERATORS).default("equals"),
            expression: z.string().min(1).max(500),
          }),
        )
        .max(5),
    )
    .optional(),
  rowLimit: z.coerce
    .number()
    .int()
    .min(1)
    .max(GSC_API_MAX_ROW_LIMIT)
    .default(GSC_DEFAULT_ROW_LIMIT),
  startRow: z.coerce.number().int().min(0).optional(),
});

/** The live reports the read-only key can fetch, by path under the API root. */
const REPORTS = new Map<
  string,
  (projectId: string, query: Record<string, string>) => Promise<unknown>
>([
  [
    "/analytics",
    async (projectId, query) => {
      const { report, ...input } = analyticsSchema.parse(query);
      return Ga4ReportingService.runReport({
        ...input,
        projectId,
        kind: report,
      });
    },
  ],
  [
    "/search-console",
    async (projectId, query) => {
      const input = searchConsoleSchema.parse(query);
      const { siteUrl, request, rows } = await GscService.getPerformance({
        ...input,
        projectId,
      });
      // Not `connectedBy`: the account's email is no part of a report.
      return {
        siteUrl,
        startDate: request.startDate,
        endDate: request.endDate,
        dimensions: request.dimensions,
        rows,
        hasMore: rows.length >= input.rowLimit,
      };
    },
  ],
  [
    "/local-services-performance",
    async (projectId, query) =>
      LocalServicesReportingService.getPerformance({
        projectId,
        ...z.object(dateRangeShape).parse(query),
      }),
  ],
  [
    "/rank-trackers",
    async (projectId) => ({
      trackers: await RankTrackingService.getConfigs(projectId, null),
    }),
  ],
]);

function analyticsStatus(code: AnalyticsErrorCode): number {
  switch (code) {
    case AnalyticsErrorCode.ValidationError:
    case AnalyticsErrorCode.Ga4ReportIncompatible:
      return 400;
    case AnalyticsErrorCode.Ga4NotConnected:
    case AnalyticsErrorCode.Ga4ReconnectRequired:
    case AnalyticsErrorCode.Ga4PropertyInaccessible:
      return 409;
    case AnalyticsErrorCode.Ga4QuotaExhausted:
      return 429;
    default:
      return 503;
  }
}

function errorResponse(status: number, error: string, message: string) {
  return Response.json({ ok: false, error, message }, { status });
}

/** One live report as JSON, or null when `path` names none. */
export async function readReport(
  path: string,
  projectId: string,
  params: URLSearchParams,
): Promise<Response | null> {
  const report = REPORTS.get(path);
  if (!report) return null;
  const query = Object.fromEntries(params);
  if (Boolean(query.startDate) !== Boolean(query.endDate)) {
    return errorResponse(
      400,
      "validation_error",
      "Provide both startDate and endDate, or neither.",
    );
  }
  try {
    return Response.json(await report(projectId, query));
  } catch (error) {
    if (error instanceof z.ZodError) {
      return errorResponse(400, "validation_error", z.prettifyError(error));
    }
    if (error instanceof AnalyticsReportError) {
      return errorResponse(
        analyticsStatus(error.code),
        error.code,
        error.message,
      );
    }
    if (error instanceof GscNotConnectedError) {
      return errorResponse(409, "gsc_not_connected", error.message);
    }
    if (
      error instanceof GscTokenError ||
      (error instanceof GscApiError && error.status === 401)
    ) {
      return errorResponse(
        409,
        "gsc_reconnect_required",
        "The Search Console connection has expired or was revoked.",
      );
    }
    if (error instanceof GscApiError) {
      return errorResponse(
        error.status === 400 || error.status === 429 ? error.status : 503,
        "gsc_request_failed",
        `Search Console refused the request (${error.status}).`,
      );
    }
    throw error;
  }
}
