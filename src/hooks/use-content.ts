import { useEffect, useState } from "react";
import { SEEDS, type ContentItem, type ContentKind } from "@/lib/content";
import { DEFAULT_SETTINGS } from "@/lib/settings";

type ContentState = { items: ContentItem[]; loading: boolean };
type ContentPayload = { items?: ContentItem[]; source?: string };

// Deduplicate concurrent consumers (Nav/Footer/palette/sections mount together
// and all read the same public endpoints). Promises are dropped once settled
// so a later navigation still sees fresh admin edits.
const contentInFlight = new Map<ContentKind, Promise<ContentPayload | null>>();
let settingsInFlight: Promise<Record<string, string> | null> | null = null;

function fetchContent(kind: ContentKind): Promise<ContentPayload | null> {
  const existing = contentInFlight.get(kind);
  if (existing) return existing;
  const request = fetch(`/api/content?kind=${encodeURIComponent(kind)}`, {
    credentials: "same-origin",
  })
    .then(async (res) => (res.ok ? ((await res.json()) as ContentPayload) : null))
    .catch(() => null)
    .finally(() => {
      if (contentInFlight.get(kind) === request) contentInFlight.delete(kind);
    });
  contentInFlight.set(kind, request);
  return request;
}

function fetchSettings(): Promise<Record<string, string> | null> {
  if (settingsInFlight) return settingsInFlight;
  const request = fetch("/api/settings", { credentials: "same-origin" })
    .then(async (res) => {
      if (!res.ok) return null;
      const data = (await res.json()) as { settings?: Record<string, string> };
      return data.settings && typeof data.settings === "object" ? data.settings : null;
    })
    .catch(() => null)
    .finally(() => {
      if (settingsInFlight === request) settingsInFlight = null;
    });
  settingsInFlight = request;
  return request;
}

/**
 * Public content hook. Renders seeds synchronously (SEO + no empty flash),
 * then replaces with the API result — the server already folds seeds in
 * when D1 is empty for the kind, so the client just trusts the response.
 */
export function usePublicContent(kind: ContentKind): ContentState {
  const [result, setResult] = useState<ContentState & { kind: ContentKind }>(() => ({
    kind,
    items: SEEDS[kind],
    loading: true,
  }));

  useEffect(() => {
    let cancelled = false;
    const fallbackItems = SEEDS[kind];
    async function load() {
      let nextItems = fallbackItems;
      try {
        const data = await fetchContent(kind);
        if (data && Array.isArray(data.items)) {
          // Never blank visible content on an ambiguous empty answer: only
          // adopt [] when the server confirms it owns the kind (source db —
          // i.e. the admin deliberately hid everything). Seed/empty sources
          // with [] mean "nothing to show", which matches what we render.
          if (data.items.length > 0 || data.source === "db" || fallbackItems.length === 0) {
            nextItems = data.items;
          }
        }
      } finally {
        if (!cancelled) setResult({ kind, items: nextItems, loading: false });
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [kind]);

  if (result.kind === kind) return { items: result.items, loading: result.loading };
  // New kind renders its seeds synchronously until the in-flight fetch settles.
  return { items: SEEDS[kind], loading: true };
}

type SettingsState = { settings: Record<string, string>; loading: boolean };
/** Site settings with synchronous defaults (SSR/test safe). */
export function useSiteSettings(): SettingsState {
  const [settings, setSettings] = useState<Record<string, string>>(DEFAULT_SETTINGS);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const loaded = await fetchSettings();
        if (!cancelled && loaded) setSettings((prev) => ({ ...prev, ...loaded }));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, []);

  return { settings, loading };
}

/**
 * Published-presence check for conditional sections (research, blogs):
 * true only once the API confirms ≥1 visible item. Fail-closed like the
 * nav — avoids linking to sections that render null. Browser-cached, so
 * Nav/Footer/Palette checks for the same kind share one response.
 */
export function useKindPresence(kind: ContentKind): boolean {
  const [presence, setPresence] = useState<{ kind: ContentKind; present: boolean } | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      const data = await fetchContent(kind);
      if (cancelled) return;
      setPresence({
        kind,
        present: Boolean(data && Array.isArray(data.items) && data.items.length > 0),
      });
    }
    load();
    return () => {
      cancelled = true;
    };
  }, [kind]);

  return presence?.kind === kind && presence.present;
}
