import { useCallback, useEffect, useRef, useState } from "react";

const LINES = [
  { p: "$", t: "boot --user=divyansh" },
  { p: ">", t: "loading kernel modules..... [ok]" },
  { p: ">", t: "mounting /home/divyansh ...... [ok]" },
  { p: ">", t: "starting devsecops.service ... [ok]" },
  { p: ">", t: "auth: ssh-key verified ........ [ok]" },
  { p: "$", t: "./portfolio --launch" },
];

/*
 * Widths as pure utility classes, pixel-perfect 1/6 fractions.
 * Bars must NOT use inline styles here: hydrated SSR nodes can lose their
 * inline width, which renders `width: auto` (i.e. a full bar) at 0%.
 */
const BAR_WIDTHS = ["w-0", "w-1/6", "w-2/6", "w-3/6", "w-4/6", "w-5/6", "w-full"];

const CHAR_MS = 6;
const LINE_MS = 35;
const HOLD_MS = 120;
const FADE_MS = 350;
const SKIP_FADE_MS = 180;

export function IntroBoot({
  onCloseStart,
  onDone,
}: {
  onCloseStart: () => void;
  onDone: () => void;
}) {
  const [step, setStep] = useState(0);
  const [typed, setTyped] = useState("");
  const [closing, setClosing] = useState(false);
  const [done, setDone] = useState(false);
  // The finish timer outlives its scheduling effect run — track it so an
  // early unmount can't fire setState/callbacks on a dead tree.
  const finishTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(finishTimer.current), []);

  const finish = useCallback(
    (delay: number) => {
      setClosing(true);
      onCloseStart();
      clearTimeout(finishTimer.current);
      finishTimer.current = setTimeout(() => {
        setDone(true);
        onDone();
      }, delay);
    },
    [onCloseStart, onDone],
  );

  const skip = useCallback(() => {
    if (closing || done) return;
    finish(SKIP_FADE_MS);
  }, [closing, done, finish]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      skip();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [skip]);

  useEffect(() => {
    if (closing || done) return;
    const reduced =
      typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (step >= LINES.length) {
      const t = setTimeout(() => finish(reduced ? 80 : FADE_MS), reduced ? 0 : HOLD_MS);
      return () => clearTimeout(t);
    }

    const line = LINES[step].t;
    if (typed.length < line.length) {
      // Reduced motion still steps through every line so the counter
      // ramps 0% → 100% instead of flashing to 100% on the first frame.
      const t = setTimeout(
        () => setTyped(reduced ? line : line.slice(0, typed.length + 1)),
        reduced ? 0 : CHAR_MS + Math.random() * 4,
      );
      return () => clearTimeout(t);
    }
    const t = setTimeout(
      () => {
        setStep((s) => s + 1);
        setTyped("");
      },
      reduced ? 10 : LINE_MS,
    );
    return () => clearTimeout(t);
  }, [typed, step, closing, done, finish]);

  if (done) return null;

  const pct = Math.min(100, Math.round((step / LINES.length) * 100));

  return (
    <div
      id="boot-screen"
      role="dialog"
      aria-modal="true"
      aria-label="Site boot intro"
      className={`fixed inset-0 z-[105] bg-background flex items-center justify-center transition-opacity duration-300 ${
        closing ? "opacity-0" : "opacity-100"
      }`}
    >
      <div className="absolute inset-0 scanlines-overlay opacity-40" />
      <div className="absolute inset-0 noise-overlay" />

      <div className="relative w-[min(640px,90vw)] font-mono text-[12px] sm:text-sm">
        <div className="flex items-center gap-2 mb-4 text-muted-foreground">
          <span className="h-2.5 w-2.5 rounded-full bg-foreground/30" />
          <span className="h-2.5 w-2.5 rounded-full bg-foreground/30" />
          <span className="h-2.5 w-2.5 rounded-full bg-foreground/30" />
          <span className="ml-3 text-[10px] uppercase tracking-[0.3em]">divyansh@arch — tty1</span>
        </div>

        <div className="border border-border/60 rounded-lg p-4 sm:p-5 bg-card/40 backdrop-blur-sm min-h-[220px]">
          {LINES.slice(0, step).map((l, i) => (
            <div key={i} className="text-foreground/80">
              <span className="text-foreground/40 mr-2">{l.p}</span>
              {l.t}
            </div>
          ))}
          {step < LINES.length && (
            <div className="text-foreground/90">
              <span className="text-foreground/40 mr-2">{LINES[step].p}</span>
              {typed}
              <span className="inline-block w-[7px] h-[14px] bg-foreground align-middle ml-0.5 animate-blink" />
            </div>
          )}
        </div>

        <div className="mt-3 flex items-center justify-between text-[10px] uppercase tracking-[0.3em] text-muted-foreground">
          <span>secure boot</span>
          <span className="tabular-nums">{pct}%</span>
        </div>
        {/* Rail starts empty and grows with the counter; width via utility
            class, never inline style (hydration note above). */}
        <div className="mt-1 h-px overflow-hidden">
          <div
            className={`h-full bg-foreground transition-[width] duration-200 ${BAR_WIDTHS[step] ?? "w-full"}`}
          />
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-[10px] text-muted-foreground/70">
          <span className="uppercase tracking-[0.3em]">shortcuts</span>
          <span>
            <kbd className="rounded border border-foreground/15 px-1 py-0.5">⌘K</kbd> search
          </span>
          <span>
            <kbd className="rounded border border-foreground/15 px-1 py-0.5">⌘`</kbd> terminal
          </span>
          <button
            type="button"
            onClick={skip}
            autoFocus
            className="ml-auto rounded-md border border-foreground/20 px-2.5 py-1.5 font-mono text-[10px] uppercase tracking-[0.2em] text-foreground/80 transition-colors hover:border-foreground/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-foreground/40"
          >
            Skip intro <span className="text-muted-foreground">Esc</span>
          </button>
        </div>
      </div>
    </div>
  );
}
