/* eslint-disable max-lines -- fork validated runs and their live fallback, one module's cases */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkflowStep } from "cloudflare:workers";
import {
  fetchRankCheckTaskHtml,
  fetchRankCheckTaskResult,
} from "@/server/lib/dataforseo";
import { toRankTrackingTimestamp } from "@/server/features/rank-tracking/rankTrackingTimestamps";
import { AppError } from "@/server/lib/errors";
import { checkBatchLive, expandToTaskInputs } from "./rankCheckPaths";
import { runQueuedCheck } from "./rankCheckQueuedPath";

const mocks = vi.hoisted(() => ({
  rankCheckBatch: vi.fn(),
  rankCheckTaskPost: vi.fn(),
  insertSnapshots: vi.fn(),
  upsertSnapshots: vi.fn(),
  deleteNotFoundSnapshots: vi.fn(),
  getSnapshotsForRun: vi.fn(),
  getBestPositionsForKeywords: vi.fn(),
  getRecentSnapshotsForConfig: vi.fn(),
  setRunErrorIfEmpty: vi.fn(),
  updateRun: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({ env: { DATABASE_PROVIDER: "d1" } }));
vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({ RankTrackingRepository: mocks }),
);
vi.mock("@/server/workflows/pgStep", () => ({
  pgStep: (
    _step: unknown,
    _name: string,
    _config: unknown,
    fn: () => unknown,
  ) => fn(),
}));
// The real module loads the metered client, which needs cloudflare:workers.
vi.mock("@/server/lib/dataforseo", () => ({
  fetchRankCheckTaskHtml: vi.fn(),
  fetchRankCheckTaskResult: vi.fn(),
  MAX_TASKS_PER_POST: 100,
}));

type CheckContext = Parameters<typeof checkBatchLive>[0];

const rankResult = (
  position: number | null,
  url: string | null = null,
  topDomains: string[] = [],
) => ({
  keywordId: "kw_0",
  keyword: "kw_0",
  position,
  url,
  serpFeatures: [],
  topDomains,
});

function checkContext(overrides: Partial<CheckContext> = {}): CheckContext {
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the paths only call the two mocked serp methods
    client: {
      serp: {
        rankCheckBatch: mocks.rankCheckBatch,
        rankCheckTaskPost: mocks.rankCheckTaskPost,
      },
    } as unknown as CheckContext["client"],
    configId: "config_1",
    providerFailures: new Map(),
    billingCustomer: {
      organizationId: "org",
      userId: "user",
      userEmail: "user@example.com",
    },
    keywords: [{ id: "kw_0", keyword: "kw_0" }],
    devices: "mobile",
    serpDepth: 40,
    domain: "example.com",
    locationCode: 2840,
    languageCode: "en",
    runId: "run_1",
    ...overrides,
  };
}

const providerFailure = () =>
  new AppError("UPSTREAM_UNAVAILABLE", "Internal SE Server Error.");

// Named the way core.ts names a request that ran out its 60s budget.
function timeout() {
  const error = new AppError("UPSTREAM_UNAVAILABLE", "request timed out");
  error.name = "DataForSEOTimeoutError";
  return error;
}

const found = { status: "fulfilled", value: rankResult(1) };
const failed = (reason: unknown) => ({ status: "rejected", reason });

async function runLive(devices: CheckContext["devices"] = "mobile") {
  const ctx = checkContext({ devices });
  vi.useFakeTimers();
  try {
    const run = checkBatchLive(
      ctx,
      expandToTaskInputs(ctx.keywords, ctx.devices),
    );
    await vi.runAllTimersAsync();
    return await run;
  } finally {
    vi.useRealTimers();
  }
}

describe("live rank check retries", () => {
  beforeEach(() => {
    mocks.rankCheckBatch.mockResolvedValue([]);
    mocks.getSnapshotsForRun.mockResolvedValue([]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  // The recovered snapshot must keep its own device: one written under the
  // other pair's device would be dropped as a duplicate of that pair's row.
  it("retries only the pair DataForSEO failed and keeps both snapshots", async () => {
    mocks.rankCheckBatch
      .mockResolvedValueOnce([found, failed(providerFailure())])
      .mockResolvedValueOnce([found]);

    await runLive("both");

    expect(mocks.rankCheckBatch).toHaveBeenLastCalledWith([
      expect.objectContaining({ device: "mobile" }),
    ]);
    expect(mocks.insertSnapshots.mock.calls).toEqual([
      [[expect.objectContaining({ device: "desktop" })]],
      [[expect.objectContaining({ device: "mobile" })]],
    ]);
    expect(mocks.setRunErrorIfEmpty).not.toHaveBeenCalled();
  });

  it("gives up after two retries and records the provider's reason", async () => {
    for (let n = 0; n < 3; n++)
      mocks.rankCheckBatch.mockResolvedValueOnce([failed(providerFailure())]);

    await runLive();

    expect(mocks.rankCheckBatch).toHaveBeenCalledTimes(3);
    expect(mocks.insertSnapshots).not.toHaveBeenCalled();
    // The bare code, so the app shows its provider-unavailable copy.
    expect(mocks.setRunErrorIfEmpty).toHaveBeenCalledWith(
      "run_1",
      "UPSTREAM_UNAVAILABLE",
    );
  });

  // A timeout may already be billed, an error on our side will not clear by
  // itself, and a failed credit hold means no call ran at all.
  it.each([
    [
      "a timeout",
      () => mocks.rankCheckBatch.mockResolvedValueOnce([failed(timeout())]),
    ],
    [
      "a failure on our side",
      () =>
        mocks.rankCheckBatch.mockResolvedValueOnce([
          failed(new AppError("INSUFFICIENT_CREDITS")),
        ]),
    ],
    [
      "a failed credit hold",
      () => mocks.rankCheckBatch.mockRejectedValueOnce(providerFailure()),
    ],
  ])("does not replay %s", async (_label, arrange) => {
    arrange();

    await runLive();

    expect(mocks.rankCheckBatch).toHaveBeenCalledOnce();
    expect(mocks.setRunErrorIfEmpty).toHaveBeenCalledOnce();
  });
});

// Real markup captured from DataForSEO task_get/html on 2026-10-12: the
// location module of a page Google served without the requested location, and
// the location chip of a page where it applied the location.
const DROPPED_PAGE =
  '<geolocation class="vr0Skf edCDP sjVJQd" accuracymode="precise"><span class="O6Aqz" jsslot=""><div class="kGoFr TaBIX n1yRGd btku5b FR7ZSc k1U36b" role="button" tabindex="0"><div class="niO4u VDgVie SlP8xc"><span class="d3o3Ad TwMgNb z1asCe" style="height:18px;line-height:18px;width:18px"><svg></svg></span><div class="sjVJQd">Use precise location</div></div></div></span></geolocation>';
const LOCALIZED_PAGE =
  '</path><circle cx="12" cy="9" r="2.5"></circle></svg></span></span></span><span><span class="V8fWH"><div></div></span><span class="BBwThe">Ellensburg, WA</span></span></div><div class="eakexd EpKMFb"><span class="JIFdL" aria-hidden="true">&nbsp;&#8729; </span><a class="N5az4b" href="#" role="button" tabindex="0"><span class="nh8Ece">Choose area</span></a><span id="tsuid_s2PNatOMLvKJ9u8PvtOYyQs_27"><div jsaction="yL';
const ready = (...pages: string[]) => ({ status: "ready" as const, pages });

const completedAt = (
  position: number | null,
  url: string | null = null,
  topDomains: string[] = [],
) => ({
  status: "completed" as const,
  result: rankResult(position, url, topDomains),
});
const historyRow = (
  position: number | null,
  url: string | null,
  topDomains: string[] | null = null,
  ageDays = 7,
) => ({
  trackingKeywordId: "kw_0",
  device: "mobile",
  position,
  url,
  topDomains: topDomains ? JSON.stringify(topDomains) : null,
  checkedAt: toRankTrackingTimestamp(
    new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000),
  ),
});

const sleep = vi.fn();

async function runQueued(validateSerps = true) {
  const ctx = checkContext({ locationCode: 1027577, validateSerps });
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- steps run directly through the pgStep mock; only sleep is called
  const step = { sleep } as unknown as WorkflowStep;
  return runQueuedCheck(step, ctx);
}

function validatedDefaults() {
  // Each post hands back one new task id, so a reposted pair gets a new crawl,
  // and nothing else the run knew about the pair.
  let nextTask = 0;
  mocks.rankCheckTaskPost.mockImplementation(
    async ({ tasks }: { tasks: Array<Record<string, unknown>> }) =>
      tasks.map(({ keywordId, keyword, device }) => ({
        keywordId,
        keyword,
        device,
        taskId: `task_${++nextTask}`,
      })),
  );
  mocks.getSnapshotsForRun.mockResolvedValue([]);
  mocks.getRecentSnapshotsForConfig.mockResolvedValue([]);
  vi.mocked(fetchRankCheckTaskResult).mockResolvedValue(completedAt(1));
  vi.mocked(fetchRankCheckTaskHtml).mockResolvedValue(ready(LOCALIZED_PAGE));
  vi.spyOn(console, "warn").mockImplementation(() => {});
}

describe("validated queued rank checks", () => {
  beforeEach(validatedDefaults);

  it("crawls a dropped-location reading again and stores the clean page", async () => {
    vi.mocked(fetchRankCheckTaskHtml).mockResolvedValueOnce(
      ready(DROPPED_PAGE),
    );
    vi.mocked(fetchRankCheckTaskResult)
      .mockResolvedValueOnce(completedAt(18))
      .mockResolvedValueOnce(completedAt(2));

    const stats = await runQueued();

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(2);
    expect(mocks.insertSnapshots).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ position: 2, device: "mobile" }),
    ]);
    expect(stats).toMatchObject({
      locationDropped: 1,
      reposted: 1,
      validated: 1,
      withheld: 0,
    });
    expect(mocks.setRunErrorIfEmpty).not.toHaveBeenCalled();
  });

  it("holds a reading whose page never shows the location", async () => {
    vi.mocked(fetchRankCheckTaskHtml).mockResolvedValue(ready(DROPPED_PAGE));

    const stats = await runQueued();

    // Four crawls and two on the late pass, then the keyword keeps its previous
    // position; finalize writes the held count into the run from these stats.
    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(6);
    expect(mocks.insertSnapshots).not.toHaveBeenCalled();
    expect(mocks.setRunErrorIfEmpty).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ withheld: 1, undelivered: 0 });
  });

  it("holds an undelivered reading instead of live-checking it", async () => {
    vi.mocked(fetchRankCheckTaskResult).mockResolvedValue({
      status: "pending",
    });

    const stats = await runQueued();

    expect(mocks.rankCheckBatch).not.toHaveBeenCalled();
    expect(mocks.insertSnapshots).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ undelivered: 1, fallbackTasks: 0 });
  });

  it("reads an unreadable page again next round and holds it when the window closes", async () => {
    vi.mocked(fetchRankCheckTaskHtml).mockRejectedValue(new Error("gone"));

    const stats = await runQueued();

    expect(mocks.insertSnapshots).not.toHaveBeenCalled();
    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(1);
    expect(stats.htmlUnavailable).toBeGreaterThan(1);
    expect(stats).toMatchObject({ undelivered: 1, withheld: 0 });
  });

  it("writes a no-results page as checked", async () => {
    vi.mocked(fetchRankCheckTaskHtml).mockResolvedValue(ready());

    const stats = await runQueued();

    expect(mocks.insertSnapshots).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ validated: 1, withheld: 0 });
  });

  // The page looks precise, so only the pair's own history can catch it.
  it("recrawls a reading that falls off the pair's recent history and stores the one that fits", async () => {
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      // Only the usual sites expire; positions this old still count.
      historyRow(1, "https://www.example.com/", null, 29),
    ]);
    vi.mocked(fetchRankCheckTaskResult)
      .mockResolvedValueOnce(completedAt(null))
      .mockResolvedValueOnce(completedAt(2, "https://www.example.com/"));

    const stats = await runQueued();

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(2);
    expect(mocks.insertSnapshots).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ position: 2 }),
    ]);
    expect(stats).toMatchObject({
      historySuspect: 1,
      reposted: 1,
      withheld: 0,
    });
  });

  it("stores a listing with no page below the pair's best position", async () => {
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(1, "https://www.example.com/"),
    ]);
    vi.mocked(fetchRankCheckTaskResult).mockResolvedValue(completedAt(2));

    await runQueued();

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(1);
    expect(mocks.insertSnapshots).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ position: 2, url: null }),
    ]);
  });

  it("keeps the usual page when one odd reading also holds the best position", async () => {
    const wrongPage = "https://www.example.com/small-business-lawyer";
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(1, wrongPage),
      historyRow(1, "https://www.example.com/dui"),
      historyRow(1, "https://www.example.com/dui"),
    ]);
    vi.mocked(fetchRankCheckTaskResult).mockResolvedValue(
      completedAt(4, wrongPage),
    );

    const stats = await runQueued();

    expect(stats).toMatchObject({ historySuspect: 4 });
  });

  it("takes the pair's usual page from an older row when its newest best has none", async () => {
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(1, null),
      historyRow(1, "https://www.example.com/"),
    ]);
    vi.mocked(fetchRankCheckTaskResult).mockResolvedValue(
      completedAt(2, "https://www.example.com/small-business-lawyer"),
    );

    const stats = await runQueued();

    expect(stats).toMatchObject({ historySuspect: 4 });
  });

  // The target never ranks here, so only the page's composition can tell a
  // national page from the keyword's own page.
  it("recrawls a page that keeps fewer than half of the pair's usual sites", async () => {
    const usual = ["a.com", "b.com", "c.com", "d.com"];
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(null, null, usual),
      historyRow(null, null, [...usual, "e.com"], 27),
    ]);
    vi.mocked(fetchRankCheckTaskResult)
      .mockResolvedValueOnce(
        completedAt(null, null, ["x.com", "y.com", "a.com"]),
      )
      .mockResolvedValueOnce(
        completedAt(null, null, ["a.com", "b.com", "c.com"]),
      );

    const stats = await runQueued();

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(2);
    expect(mocks.insertSnapshots).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({
        topDomains: JSON.stringify(["a.com", "b.com", "c.com"]),
      }),
    ]);
    expect(stats).toMatchObject({ historySuspect: 1, withheld: 0 });
  });

  it("judges a pair by its typical position, not one fluke at the top", async () => {
    const page = "https://www.example.com/";
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(1, page),
      historyRow(14, page),
      historyRow(14, page),
    ]);
    vi.mocked(fetchRankCheckTaskResult).mockResolvedValue(
      completedAt(15, page),
    );

    await runQueued();

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(1);
    expect(mocks.insertSnapshots).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ position: 15 }),
    ]);
  });

  it("stores a gain on another page once a second crawl agrees", async () => {
    const usual = "https://www.example.com/yakima";
    const other = "https://www.example.com/sunnyside";
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(6, usual),
      historyRow(6, usual),
    ]);
    vi.mocked(fetchRankCheckTaskResult)
      .mockResolvedValueOnce(completedAt(2, other))
      .mockResolvedValueOnce(completedAt(null))
      .mockResolvedValueOnce(completedAt(3, other));

    await runQueued();

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(3);
    expect(mocks.insertSnapshots).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ position: 3, url: other }),
    ]);
  });

  it("holds a gain on another page that no second crawl repeats", async () => {
    const usual = "https://www.example.com/yakima";
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(6, usual),
      historyRow(6, usual),
    ]);
    vi.mocked(fetchRankCheckTaskResult)
      .mockResolvedValueOnce(
        completedAt(2, "https://www.example.com/sunnyside"),
      )
      .mockResolvedValue(completedAt(null));

    const stats = await runQueued();

    expect(mocks.insertSnapshots).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ withheld: 1 });
  });

  it("accepts a reading at the pair's best position whatever else its page shows", async () => {
    const usual = ["a.com", "b.com", "c.com"];
    const page = "https://www.example.com/";
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(1, page, usual),
      historyRow(1, page, usual),
    ]);
    vi.mocked(fetchRankCheckTaskResult).mockResolvedValue(
      completedAt(1, page, ["x.com", "y.com", "z.com"]),
    );

    const stats = await runQueued();

    expect(mocks.insertSnapshots).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ historySuspect: 0 });
  });

  it("does not judge composition from rows that list google.com for hidden results", async () => {
    const stored = ["google.com", "a.com", "b.com", "c.com"];
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(null, null, stored),
      historyRow(null, null, stored),
    ]);
    vi.mocked(fetchRankCheckTaskResult).mockResolvedValue(
      completedAt(null, null, ["x.com", "y.com", "z.com"]),
    );

    const stats = await runQueued();

    expect(mocks.insertSnapshots).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ historySuspect: 0 });
  });

  it("does not judge composition from a single stored page", async () => {
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(null, null, ["a.com", "b.com", "c.com", "d.com"]),
    ]);
    vi.mocked(fetchRankCheckTaskResult).mockResolvedValue(
      completedAt(null, null, ["x.com", "y.com", "z.com"]),
    );

    const stats = await runQueued();

    expect(mocks.insertSnapshots).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ historySuspect: 0 });
  });

  // A held page is never stored, so a pair whose stored pages are wrong or
  // outdated would otherwise be held on every run from then on.
  it("does not judge composition from pages stored over four weeks ago", async () => {
    const outdated = ["a.com", "b.com", "c.com", "d.com"];
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(null, null, outdated, 29),
      historyRow(null, null, outdated, 29),
    ]);
    vi.mocked(fetchRankCheckTaskResult).mockResolvedValue(
      completedAt(null, null, ["x.com", "y.com", "z.com"]),
    );

    const stats = await runQueued();

    expect(mocks.insertSnapshots).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ historySuspect: 0, withheld: 0 });
  });

  it("accepts an unranked reading for a pair with no ranked history", async () => {
    vi.mocked(fetchRankCheckTaskResult).mockResolvedValue(completedAt(null));

    const stats = await runQueued();

    expect(mocks.insertSnapshots).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ historySuspect: 0, validated: 1 });
  });

  // The first page arrives in the last round that can still repost (~15
  // minutes in), and the new crawl takes three more rounds; the window still
  // collects it instead of holding the pair.
  it("recrawls a dropped page that arrives late in the window", async () => {
    vi.mocked(fetchRankCheckTaskResult)
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce(completedAt(18))
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "pending" });
    vi.mocked(fetchRankCheckTaskHtml).mockResolvedValueOnce(
      ready(DROPPED_PAGE),
    );

    const stats = await runQueued();

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(2);
    expect(mocks.insertSnapshots).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ position: 1 }),
    ]);
    expect(stats).toMatchObject({ reposted: 1, withheld: 0 });
  });

  it("comes back after a pause for a reading the first pass would hold", async () => {
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(1, "https://www.example.com/"),
    ]);
    vi.mocked(fetchRankCheckTaskResult)
      .mockResolvedValueOnce(completedAt(null))
      .mockResolvedValueOnce(completedAt(null))
      .mockResolvedValueOnce(completedAt(null))
      .mockResolvedValueOnce(completedAt(null))
      .mockResolvedValueOnce(completedAt(1, "https://www.example.com/"));

    const stats = await runQueued();

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(5);
    expect(mocks.insertSnapshots).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ position: 1 }),
    ]);
    expect(stats).toMatchObject({ reposted: 4, withheld: 0 });
  });

  it("stops first-pass reposts once the window can no longer collect a new crawl", async () => {
    vi.mocked(fetchRankCheckTaskResult)
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce({ status: "pending" })
      .mockResolvedValueOnce(completedAt(1));
    vi.mocked(fetchRankCheckTaskHtml).mockResolvedValue(ready(DROPPED_PAGE));

    const stats = await runQueued();

    // The first crawl arrives too late to repost; only the late pass follows.
    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(4);
    expect(stats).toMatchObject({ withheld: 1, reposted: 3 });
  });

  it("does not read pages on a plain queued check", async () => {
    await runQueued(false);

    expect(fetchRankCheckTaskHtml).not.toHaveBeenCalled();
    expect(mocks.insertSnapshots).toHaveBeenCalledTimes(1);
  });
});

describe("validated queued rank checks: a fall below the pair's history", () => {
  const usual = "https://www.example.com/expungements";
  const home = "https://www.example.com/";
  const sites = ["a.com", "b.com", "c.com"];
  const readAs = (...readings: ReturnType<typeof completedAt>[]) => {
    const last = readings[readings.length - 1];
    for (const reading of readings.slice(0, -1))
      vi.mocked(fetchRankCheckTaskResult).mockResolvedValueOnce(reading);
    vi.mocked(fetchRankCheckTaskResult).mockResolvedValue(last);
  };

  beforeEach(() => {
    validatedDefaults();
    mocks.getRecentSnapshotsForConfig.mockResolvedValue([
      historyRow(1, usual, sites),
      historyRow(1, usual, sites),
    ]);
  });

  // The fourth crawl ends the first pass, so the fifth is the first one far
  // enough from the others to confirm them.
  it.each([
    ["another page", completedAt(6, home), completedAt(7, home)],
    ["the usual page", completedAt(15, usual), completedAt(15, usual)],
  ])(
    "stores %s ranking lower once the late pass agrees with every crawl",
    async (_label, first, later) => {
      readAs(first, later);

      const stats = await runQueued();

      expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(5);
      expect(mocks.insertSnapshots).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({
          position: later.result.position,
          url: later.result.url,
        }),
      ]);
      expect(stats).toMatchObject({ historySuspect: 4, withheld: 0 });
    },
  );

  const lower = completedAt(7, home);

  // The first crawl arrives too late to repost, so the late pass starts with
  // one earlier reading to agree with.
  it("needs two earlier crawls before it believes a lower reading", async () => {
    const pending = { status: "pending" as const };
    for (let round = 0; round < 6; round++)
      vi.mocked(fetchRankCheckTaskResult).mockResolvedValueOnce(pending);
    readAs(lower);

    await runQueued();

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(3);
    expect(mocks.insertSnapshots).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["one crawl missed the site", [lower, completedAt(null), lower]],
    ["one crawl read another position", [completedAt(3, home), lower]],
    ["one crawl read another page", [completedAt(7, `${home}dui`), lower]],
    ["no crawl found the site", [completedAt(null)]],
    [
      "its page is not the keyword's",
      [completedAt(7, home, ["x.com", "y.com", "z.com"])],
    ],
  ])("holds a lower reading when %s", async (_label, readings) => {
    readAs(...readings);

    const stats = await runQueued();

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(6);
    expect(mocks.insertSnapshots).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ historySuspect: 6, withheld: 1 });
  });
});

describe("validated queued rank checks: what the queue takes and returns", () => {
  beforeEach(validatedDefaults);

  // The queue delivers only after the late pass has begun, however many
  // rounds the first pass polls.
  it("collects a reading still queued when the first pass ends", async () => {
    vi.mocked(fetchRankCheckTaskResult).mockImplementation(async () =>
      sleep.mock.calls.some(([name]) => name === "late-pass-wait")
        ? completedAt(1)
        : { status: "pending" },
    );

    const stats = await runQueued();

    expect(mocks.rankCheckTaskPost).toHaveBeenCalledTimes(1);
    expect(mocks.insertSnapshots).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ position: 1 }),
    ]);
    expect(stats).toMatchObject({ undelivered: 0 });
  });

  // The engine rebuilds a failed step's error with its name before the message.
  it("reports why the post failed when no task was queued", async () => {
    mocks.rankCheckTaskPost.mockRejectedValueOnce(
      new Error("AppError: Invalid Field: 'stop_crawl_on_match'."),
    );

    const stats = await runQueued();

    expect(fetchRankCheckTaskResult).not.toHaveBeenCalled();
    expect(stats).toMatchObject({
      queueTasks: 0,
      undelivered: 1,
      postError: "Invalid Field: 'stop_crawl_on_match'.",
    });
  });
});
