import type { ReactNode } from "react";
import { CheckIcon, WarningIcon } from "@phosphor-icons/react";
import { Btn, Spinner } from "@/client/components/optic";
import { QueryError } from "@/client/components/QueryState";

export type AccountSelection = {
  accountId: string;
  customerId: string;
  loginCustomerId: string | null;
};

type GrantAccounts = {
  accountId: string;
  email: string | null;
  requiresReconnect: boolean;
  accessPending: boolean;
  setupRequired: boolean;
  accountsUnavailable: boolean;
  truncated: boolean;
  accounts: Array<{
    customerId: string;
    loginCustomerId: string | null;
    descriptiveName: string | null;
    currencyCode: string | null;
    hasLocalServicesCampaigns: boolean;
    isSelected: boolean;
  }>;
};

function WarnNote({ children }: { children: ReactNode }) {
  return (
    <div className="o-ws-note o-ws-note-warn">
      <WarningIcon aria-hidden />
      <div className="o-ws-note-text">
        <p>{children}</p>
      </div>
    </div>
  );
}

/** Fork: the Google Ads accounts the linked Google accounts reach, one to
 *  pick for Local Services reporting. */
export function GoogleAdsAccountPicker({
  loading,
  error,
  grants,
  selection,
  onSelect,
  onSave,
  saving,
  linking,
  onRetry,
  onCancel,
  onReconnect,
}: {
  loading: boolean;
  error: boolean;
  grants: GrantAccounts[];
  selection: AccountSelection | null;
  onSelect: (selection: AccountSelection) => void;
  onSave: () => void;
  saving: boolean;
  linking: boolean;
  onRetry: () => void;
  onCancel?: () => void;
  onReconnect: () => void;
}) {
  if (loading) {
    return (
      <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
        <Spinner label="Loading Google Ads accounts…" />
        <span aria-hidden>Loading Google Ads accounts…</span>
      </span>
    );
  }
  if (error) {
    return (
      <QueryError
        fallback="Could not load Google Ads accounts."
        onRetry={onRetry}
      />
    );
  }
  const accessPending = grants.some((grant) => grant.accessPending);
  const setupRequired = grants.some((grant) => grant.setupRequired);
  const requiresReconnect = grants.some((grant) => grant.requiresReconnect);
  const accountsUnavailable = grants.some((grant) => grant.accountsUnavailable);
  const truncated = grants.some((grant) => grant.truncated);
  const connectedEmail =
    grants.map((grant) => grant.email).find(Boolean) ?? null;
  const candidates = grants.flatMap((grant) =>
    grant.accounts.map((candidate) => ({ grant, candidate })),
  );
  const reconnectButton = (
    <div>
      <Btn size="sm" onClick={onReconnect} pending={linking}>
        {linking ? "Opening Google…" : "Reconnect with Google"}
      </Btn>
    </div>
  );
  return (
    <>
      {accessPending ? (
        <WarnNote>
          Google Ads API access is still pending on Google&apos;s side
          (developer token approval or API enablement). Until Google approves
          it, OpenSEO can&apos;t read your Ads accounts, so they&apos;ll appear
          here once onboarding finishes — no changes needed here.
        </WarnNote>
      ) : null}
      {setupRequired ? (
        <WarnNote>
          GOOGLE_ADS_DEVELOPER_TOKEN is not set on this deployment, so Google
          Ads accounts can&apos;t be listed. This is a setup step here, not
          something to wait on Google for.
        </WarnNote>
      ) : null}
      {requiresReconnect ? (
        <>
          <p className="o-ws-gcard-desc">
            The Google Ads connection expired. Reconnect to continue.
          </p>
          {reconnectButton}
        </>
      ) : null}
      {candidates.length > 0 ? (
        <div>
          <p
            id="google-ads-account-legend"
            className="mb-2 text-sm font-medium"
          >
            Choose the Ads account with your Local Services campaigns
          </p>
          {truncated ? (
            <p className="o-ws-gcard-desc mb-2 text-xs">
              This Google account reaches more Ads accounts than are listed
              here. If the one you want is missing, connect a Google account
              with narrower access.
            </p>
          ) : null}
          <div
            role="radiogroup"
            aria-labelledby="google-ads-account-legend"
            className="grid grid-cols-1 gap-2"
          >
            {candidates.map(({ grant, candidate }) => {
              const chosen =
                selection?.accountId === grant.accountId &&
                selection.customerId === candidate.customerId;
              return (
                <button
                  key={`${grant.accountId}:${candidate.customerId}`}
                  type="button"
                  role="radio"
                  aria-checked={chosen}
                  disabled={saving}
                  className="o-ws-choice"
                  onClick={() =>
                    onSelect({
                      accountId: grant.accountId,
                      customerId: candidate.customerId,
                      loginCustomerId: candidate.loginCustomerId,
                    })
                  }
                >
                  <span className="o-ws-choice-mark" aria-hidden>
                    {chosen ? <CheckIcon /> : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <b className="truncate">
                      {candidate.descriptiveName ?? candidate.customerId}
                    </b>
                    <small className="truncate">
                      ID {candidate.customerId}
                      {grant.email ? ` · ${grant.email}` : ""}
                    </small>
                  </span>
                  {candidate.hasLocalServicesCampaigns ? (
                    <span className="o-ws-status" data-tone="ok">
                      Local Services
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : !accessPending && !setupRequired && !requiresReconnect ? (
        <>
          <p className="o-ws-gcard-desc">
            {`No Google Ads accounts found on the connected Google account${connectedEmail ? ` (${connectedEmail})` : ""}.`}
            {accountsUnavailable
              ? " This usually means the Google Ads permission was left unchecked on Google's consent screen."
              : " If this is the wrong Google account, reconnect and pick another."}
          </p>
          {reconnectButton}
        </>
      ) : null}
      <div className="o-ws-gcard-actions">
        {onCancel ? (
          <Btn variant="quiet" size="sm" disabled={saving} onClick={onCancel}>
            Cancel
          </Btn>
        ) : null}
        <Btn
          variant="primary"
          size="sm"
          onClick={onSave}
          disabled={!selection}
          pending={saving}
        >
          {saving ? "Saving…" : "Use this account"}
        </Btn>
      </div>
    </>
  );
}
