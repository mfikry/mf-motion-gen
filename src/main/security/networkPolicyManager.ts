import type { SecurityViolationEvent } from "../../shared/previewContracts.js";

export type NetworkPolicyViolationHandler = (violation: SecurityViolationEvent) => void;

export interface NetworkEvaluationResult {
  allow: boolean;
  reason: string;
}

function toCanonicalEncodedPathname(rawPath: string): string {
  const normalized = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return new URL(normalized, "mf-asset://origin").pathname;
}

/**
 * Pure request policy evaluator shared between Electron session.webRequest.onBeforeRequest
 * and automated unit/security verification suites.
 */
export function evaluateNetworkRequestPolicy(
  rawUrl: string,
  resourceType: string,
  activeSessionId: string,
  allowedEntryPath: string
): NetworkEvaluationResult {
  try {
    const parsed = new URL(rawUrl);
    const isValidCustomSession =
      parsed.protocol === "mf-asset:" &&
      parsed.hostname === activeSessionId &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === "";

    if (resourceType === "mainFrame") {
      const canonicalAllowedPath = toCanonicalEncodedPathname(allowedEntryPath);
      const isExactEntry =
        isValidCustomSession &&
        parsed.pathname === canonicalAllowedPath &&
        parsed.search === "";
      if (isExactEntry) {
        return { allow: true, reason: "allowed_entry_mainFrame" };
      }
      return { allow: false, reason: "blocked_non_entry_mainFrame" };
    }

    if (resourceType === "subFrame") {
      return { allow: false, reason: "blocked_subFrame" };
    }

    if (parsed.protocol === "data:" || parsed.protocol === "blob:") {
      return { allow: true, reason: "allowed_inline_data_or_blob" };
    }

    if (isValidCustomSession) {
      return { allow: true, reason: "allowed_session_subresource" };
    }

    return {
      allow: false,
      reason: `blocked_external_or_forbidden_scheme:${parsed.protocol}`,
    };
  } catch {
    return { allow: false, reason: "blocked_malformed_url" };
  }
}

/**
 * Validates HTTP redirects (Location header or Chromium redirect target) so subresources
 * can never bounce out of the active `mf-asset://<sessionId>` origin.
 */
export function evaluateRedirectPolicy(
  targetLocationUrl: string,
  activeSessionId: string
): NetworkEvaluationResult {
  try {
    const parsed = new URL(targetLocationUrl);
    if (
      parsed.protocol === "mf-asset:" &&
      parsed.hostname === activeSessionId &&
      parsed.port === "" &&
      parsed.username === "" &&
      parsed.password === ""
    ) {
      return { allow: true, reason: "allowed_same_session_redirect" };
    }
    return {
      allow: false,
      reason: `blocked_cross_origin_redirect:${parsed.protocol}//${parsed.host}`,
    };
  } catch {
    return { allow: false, reason: "blocked_malformed_redirect_target" };
  }
}

/**
 * Registers the single authoritative webRequest.onBeforeRequest + redirect containment
 * listeners on the dedicated ephemeral preview session. Blocks http/https/ws/wss/file/ftp
 * and cross-session mf-asset:// access—including requests and redirects initiated dynamically.
 */
export function registerCentralizedNetworkPolicy(
  previewSession: Electron.Session,
  activeSessionId: string,
  allowedEntryPath: string,
  onViolation?: NetworkPolicyViolationHandler
): void {
  const filter = { urls: ["<all_urls>", "ws://*/*", "wss://*/*", "file://*/*", "ftp://*/*"] };

  previewSession.webRequest.onBeforeRequest(filter, (details, callback) => {
    const verdict = evaluateNetworkRequestPolicy(
      details.url,
      details.resourceType,
      activeSessionId,
      allowedEntryPath
    );
    if (verdict.allow) {
      callback({ cancel: false });
      return;
    }

    onViolation?.({
      sessionId: activeSessionId,
      source: "webRequest",
      url: details.url,
      resourceType: details.resourceType,
      reason: verdict.reason,
      timestampMs: Date.now(),
    });
    callback({ cancel: true });
  });

  previewSession.webRequest.onHeadersReceived(filter, (details, callback) => {
    if (details.statusCode >= 300 && details.statusCode < 400) {
      const locationEntry = Object.entries(details.responseHeaders ?? {}).find(
        ([k]) => k.toLowerCase() === "location"
      );
      const rawLocation = Array.isArray(locationEntry?.[1]) ? locationEntry[1][0] : undefined;
      if (rawLocation) {
        let resolvedLocation = rawLocation;
        try {
          resolvedLocation = new URL(rawLocation, details.url).href;
        } catch {
          resolvedLocation = rawLocation;
        }
        const redirectVerdict = evaluateRedirectPolicy(resolvedLocation, activeSessionId);
        if (!redirectVerdict.allow) {
          onViolation?.({
            sessionId: activeSessionId,
            source: "webRequest",
            url: resolvedLocation,
            resourceType: details.resourceType,
            reason: redirectVerdict.reason,
            timestampMs: Date.now(),
          });
          callback({ cancel: true });
          return;
        }
      }
    }
    callback({ cancel: false });
  });

  previewSession.webRequest.onBeforeRedirect(filter, (details) => {
    const verdict = evaluateRedirectPolicy(details.redirectURL, activeSessionId);
    if (!verdict.allow) {
      onViolation?.({
        sessionId: activeSessionId,
        source: "webRequest",
        url: details.redirectURL,
        resourceType: details.resourceType,
        reason: verdict.reason,
        timestampMs: Date.now(),
      });
    }
  });
}
