import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runReport: vi.fn(),
  getSearchPerformance: vi.fn(),
  getLocalServicesPerformance: vi.fn(),
  getConfigs: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  env: { OPENSEO_HISTORY_READ_KEY: "read-only-key" },
}));
vi.mock("@/server/features/ga4/services/Ga4ReportingService", () => ({
  Ga4ReportingService: { runReport: mocks.runReport },
}));
vi.mock("@/server/features/gsc/services/GscService", () => ({
  GscService: { getPerformance: mocks.getSearchPerformance },
}));
vi.mock(
  "@/server/features/google-ads/services/LocalServicesReportingService",
  () => ({
    LocalServicesReportingService: {
      getPerformance: mocks.getLocalServicesPerformance,
    },
  }),
);
vi.mock("@/server/features/rank-tracking/services/RankTrackingService", () => ({
  RankTrackingService: { getConfigs: mocks.getConfigs },
}));
vi.mock("@/server/features/seo-history/services/SeoHistoryService", () => ({
  SeoHistoryService: {},
}));

import {
  AnalyticsErrorCode,
  AnalyticsReportError,
} from "@/server/lib/analyticsErrors";
import { GscTokenError } from "@/server/lib/gscErrors";
import { handleSeoHistoryRequest } from "./http";

const projectId = "11111111-1111-4111-8111-111111111111";

function read(
  path: string,
  query: Record<string, string> = {},
  key = "read-only-key",
) {
  const params = new URLSearchParams({ projectId, ...query });
  return handleSeoHistoryRequest(
    new Request(`https://open-seo.test/api/seo-history${path}?${params}`, {
      headers: { Authorization: `Bearer ${key}` },
    }),
  );
}

describe("live reports on the read-only API", () => {
  beforeEach(() => {
    mocks.runReport.mockResolvedValue({ status: "ok", rows: [] });
    mocks.getSearchPerformance.mockResolvedValue({
      siteUrl: "sc-domain:example.com",
      connectedBy: "owner@example.com",
      request: {
        startDate: "2026-11-01",
        endDate: "2026-11-30",
        dimensions: ["query", "page"],
      },
      rows: [{ keys: ["dui lawyer", "/dui"], clicks: 1, impressions: 9 }],
    });
  });

  it("asks for the read key before it runs a report", async () => {
    const response = await read(
      "/analytics",
      { report: "traffic_acquisition" },
      "wrong",
    );
    expect(response.status).toBe(401);
    expect(mocks.runReport).not.toHaveBeenCalled();
  });

  it("maps the query string to a Google Analytics report", async () => {
    const response = await read("/analytics", {
      report: "key_events",
      breakdown: "event_and_landing_page",
      comparePreviousPeriod: "false",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      limit: "20",
    });
    expect(response.status).toBe(200);
    expect(mocks.runReport).toHaveBeenCalledWith({
      projectId,
      kind: "key_events",
      channel: "all",
      breakdown: "event_and_landing_page",
      comparePreviousPeriod: false,
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      limit: 20,
    });
  });

  it("returns Search Console rows without the connected account's email", async () => {
    const response = await read("/search-console", {
      dimensions: "query,page",
      filters:
        '[{"dimension":"page","operator":"contains","expression":"/dui"}]',
    });
    expect(mocks.getSearchPerformance).toHaveBeenCalledWith({
      projectId,
      dimensions: ["query", "page"],
      filters: [
        { dimension: "page", operator: "contains", expression: "/dui" },
      ],
      rowLimit: 250,
    });
    const body = await response.text();
    expect(body).toContain("dui lawyer");
    expect(body).not.toContain("owner@example.com");
  });

  it.each([
    ["/analytics", { report: "users_by_name" }],
    ["/analytics", { report: "key_events", startDate: "2026-11-01" }],
    ["/search-console", { filters: "not json" }],
    ["/search-console", { dimensions: "email" }],
  ])("refuses a query it cannot read: %s %o", async (path, query) => {
    const response = await read(path, query);
    expect(response.status).toBe(400);
  });

  it("tells a lost connection from a failure", async () => {
    mocks.runReport.mockRejectedValue(
      new AnalyticsReportError(
        AnalyticsErrorCode.Ga4ReconnectRequired,
        "The Google Analytics connection has expired or was revoked.",
      ),
    );
    mocks.getSearchPerformance.mockRejectedValue(new GscTokenError("expired"));
    const analytics = await read("/analytics", { report: "key_events" });
    const search = await read("/search-console");
    expect([analytics.status, search.status]).toEqual([409, 409]);
    expect(await search.json()).toMatchObject({
      error: "gsc_reconnect_required",
    });
  });

  it("answers 404 for a path that names no report", async () => {
    expect((await read("/nothing")).status).toBe(404);
  });
});
