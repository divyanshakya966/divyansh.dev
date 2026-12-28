import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { IntroBoot } from "@/components/portfolio/IntroBoot";
import { setMatchMedia } from "../../setup";

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms));
}

describe("IntroBoot", () => {
  it("renders the boot screen immediately without a GRUB prompt", () => {
    render(<IntroBoot onCloseStart={() => {}} onDone={() => {}} />);
    expect(screen.getByText("divyansh@arch — tty1")).toBeInTheDocument();
    expect(screen.getByText("secure boot")).toBeInTheDocument();
    expect(screen.getByText("0%")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /skip intro/i })).toBeInTheDocument();
    expect(screen.queryByText(/GNU GRUB/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/auto boot/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/press enter/i)).not.toBeInTheDocument();
  });

  it("types lines one by one, reaches 100%, and closes", () => {
    vi.useFakeTimers();
    try {
      const onCloseStart = vi.fn();
      const onDone = vi.fn();
      const { container } = render(<IntroBoot onCloseStart={onCloseStart} onDone={onDone} />);
      const bootScreen = container.querySelector("#boot-screen")!;

      let sawTyped = false;
      let sawPct = false;
      let guard = 0;
      while (document.querySelector("#boot-screen") && guard++ < 2000) {
        advance(25);
        if (!document.querySelector("#boot-screen")) break;
        if (bootScreen.textContent!.includes("boot --user=divyansh")) sawTyped = true;
        if (bootScreen.textContent!.includes("100%")) sawPct = true;
      }

      expect(sawTyped).toBe(true);
      expect(sawPct).toBe(true);
      expect(onCloseStart).toHaveBeenCalled();
      expect(onDone).toHaveBeenCalled();
      expect(document.querySelector("#boot-screen")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fast-forwards reduced motion from 0% instead of flashing 100%", () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(window, "matchMedia", {
        writable: true,
        value: (query: string) => ({
          matches: query.includes("prefers-reduced-motion: reduce"),
          addEventListener: () => {},
          removeEventListener: () => {},
          addListener: () => {},
          removeListener: () => {},
        }),
      });
      const onCloseStart = vi.fn();
      const onDone = vi.fn();
      const { container } = render(<IntroBoot onCloseStart={onCloseStart} onDone={onDone} />);
      // The counter starts at 0% even with reduced motion.
      expect(container.querySelector("#boot-screen")!.textContent).toContain("0%");
      // Lines appear whole (no char-by-char typing) and the counter ramps up to 100%.
      let reached = false;
      let guard = 0;
      while (guard++ < 300) {
        const el = container.querySelector("#boot-screen");
        if (!el) break;
        if (el.textContent!.includes("100%")) {
          reached = true;
          break;
        }
        advance(25);
      }
      expect(reached).toBe(true);
      advance(100);
      expect(onCloseStart).toHaveBeenCalled();
      advance(100);
      expect(onDone).toHaveBeenCalled();
      expect(document.querySelector("#boot-screen")).not.toBeInTheDocument();
    } finally {
      setMatchMedia({});
      vi.useRealTimers();
    }
  });

  it("can be skipped from the Skip intro button", () => {
    vi.useFakeTimers();
    try {
      const onCloseStart = vi.fn();
      const onDone = vi.fn();
      render(<IntroBoot onCloseStart={onCloseStart} onDone={onDone} />);
      act(() => {
        fireEvent.click(screen.getByRole("button", { name: /skip intro/i }));
      });
      expect(onCloseStart).toHaveBeenCalledTimes(1);
      expect(onDone).not.toHaveBeenCalled();
      advance(200);
      expect(onDone).toHaveBeenCalledTimes(1);
      expect(document.querySelector("#boot-screen")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips with Escape and ignores other keys", () => {
    const onCloseStart = vi.fn();
    render(<IntroBoot onCloseStart={onCloseStart} onDone={() => {}} />);
    act(() => {
      fireEvent.keyDown(window, { key: "Enter" });
      fireEvent.keyDown(window, { key: "r", metaKey: true });
      fireEvent.keyDown(window, { key: "Tab" });
      fireEvent.keyDown(window, { key: "F5" });
    });
    expect(onCloseStart).not.toHaveBeenCalled();
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(onCloseStart).toHaveBeenCalledTimes(1);
  });

  it("unmounts cleanly without errors mid-typing", () => {
    vi.useFakeTimers();
    try {
      const { unmount } = render(<IntroBoot onCloseStart={() => {}} onDone={() => {}} />);
      advance(200);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});
