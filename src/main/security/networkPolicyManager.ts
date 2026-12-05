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

    if (resourceType === "sharedWorker" || resourceType === "serviceWorker") {
      return { allow: false, reason: `blocked_${resourceType}` };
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

export const PREVIEW_WEBRTC_IP_HANDLING_POLICY = "disable_non_proxied_udp" as const;

export interface PreviewWebRtcPolicyResult {
  applied: boolean;
  policy: string | null;
}

/**
 * Registers strict default-deny permission, permission-check, and device-permission
 * handlers on the isolated per-preview Electron Session before untrusted content loads.
 */
export function registerPreviewPermissionPolicy(
  previewSession: Electron.Session,
  activeSessionId: string,
  onViolation?: NetworkPolicyViolationHandler
): void {
  previewSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    const reqUrl =
      details && "requestingUrl" in details && typeof details.requestingUrl === "string"
        ? details.requestingUrl
        : "about:blank";
    onViolation?.({
      sessionId: activeSessionId,
      source: "permission",
      url: reqUrl,
      reason: `blocked_permission_request:${permission}`,
      timestampMs: Date.now(),
    });
    callback(false);
  });

  previewSession.setPermissionCheckHandler((_webContents, _permission, _requestingOrigin, _details) => {
    return false;
  });

  if (typeof previewSession.setDevicePermissionHandler === "function") {
    previewSession.setDevicePermissionHandler((details) => {
      onViolation?.({
        sessionId: activeSessionId,
        source: "permission",
        url: typeof details?.origin === "string" ? details.origin : "about:blank",
        reason: `blocked_device_permission:${details?.deviceType ?? "unknown"}`,
        timestampMs: Date.now(),
      });
      return false;
    });
  }

  // Cancel Electron device chooser events (HID/USB/Serial) so no device can be selected
  if (typeof previewSession.on === "function") {
    previewSession.on("select-hid-device", (event, _details, callback) => {
      event.preventDefault();
      onViolation?.({
        sessionId: activeSessionId,
        source: "permission",
        url: "about:blank",
        reason: "blocked_device_chooser:hid",
        timestampMs: Date.now(),
      });
      callback();
    });
    previewSession.on("select-usb-device", (event, _details, callback) => {
      event.preventDefault();
      onViolation?.({
        sessionId: activeSessionId,
        source: "permission",
        url: "about:blank",
        reason: "blocked_device_chooser:usb",
        timestampMs: Date.now(),
      });
      callback();
    });
    previewSession.on("select-serial-port", (event, _portList, _webContents, callback) => {
      event.preventDefault();
      onViolation?.({
        sessionId: activeSessionId,
        source: "permission",
        url: "about:blank",
        reason: "blocked_device_chooser:serial",
        timestampMs: Date.now(),
      });
      callback("");
    });
  }
}

/**
 * Applies Electron WebContents WebRTC IP handling restriction (`disable_non_proxied_udp`)
 * on the isolated preview WebContents before untrusted HTML/JS executes.
 */
export function applyPreviewWebRtcPolicy(
  webContents: Electron.WebContents
): PreviewWebRtcPolicyResult {
  if (typeof webContents.setWebRTCIPHandlingPolicy !== "function") {
    return { applied: false, policy: null };
  }
  webContents.setWebRTCIPHandlingPolicy(PREVIEW_WEBRTC_IP_HANDLING_POLICY);
  const effectivePolicy =
    typeof webContents.getWebRTCIPHandlingPolicy === "function"
      ? webContents.getWebRTCIPHandlingPolicy()
      : PREVIEW_WEBRTC_IP_HANDLING_POLICY;
  return { applied: true, policy: effectivePolicy };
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
