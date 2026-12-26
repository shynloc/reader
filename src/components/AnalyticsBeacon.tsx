"use client";

import { useEffect, useRef } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import {publicAnalyticsPath,analyticsReferrerOrigin} from '@/lib/public-analytics';

const SID_KEY = "reader_sid";

function sessionId() {
  try {
    let id = localStorage.getItem(SID_KEY);
    if (!id) {
      id =
        typeof crypto !== "undefined" && crypto.randomUUID
          ? crypto.randomUUID()
          : `s_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(SID_KEY, id);
    }
    return id;
  } catch {
    return `s_${Date.now()}`;
  }
}

function send(payload: Record<string, unknown>, keepalive = false) {
  const body = JSON.stringify(payload);
  if (keepalive && typeof navigator !== "undefined" && navigator.sendBeacon) {
    const blob = new Blob([body], { type: "application/json" });
    navigator.sendBeacon("/api/analytics", blob);
    return;
  }
  void fetch("/api/analytics", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive,
  }).catch(() => {});
}

export function AnalyticsBeacon() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const enteredAt = useRef<number>(Date.now());
  const pathRef = useRef<string>("/");

  useEffect(() => {
    const q = searchParams?.toString();
    const path = publicAnalyticsPath((q ? `${pathname}?${q}` : pathname || "/")+(typeof window!=='undefined'?window.location.hash:''));
    if(!path)return;
    pathRef.current = path;
    enteredAt.current = Date.now();

    const sp = new URLSearchParams(q || "");
    send({
      type: "pageview",
      session_id: sessionId(),
      path,
      referrer: analyticsReferrerOrigin(typeof document !== "undefined" ? document.referrer : ""),
      utm_source: sp.get("utm_source") || "",
      utm_medium: sp.get("utm_medium") || "",
      utm_campaign: sp.get("utm_campaign") || "",
      user_agent: typeof navigator !== "undefined" ? navigator.userAgent : "",
    });

    const flushDwell = () => {
      const ms = Date.now() - enteredAt.current;
      if (ms < 1000) return;
      send(
        {
          type: "dwell",
          session_id: sessionId(),
          path: pathRef.current,
          duration_ms: ms,
        },
        true
      );
    };

    const onHide = () => {
      if (document.visibilityState === "hidden") flushDwell();
    };
    window.addEventListener("pagehide", flushDwell);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      flushDwell();
      window.removeEventListener("pagehide", flushDwell);
      document.removeEventListener("visibilitychange", onHide);
    };
  }, [pathname, searchParams]);

  return null;
}
