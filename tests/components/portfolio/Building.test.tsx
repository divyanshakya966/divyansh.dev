import { describe, expect, it, vi, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { Building } from "@/components/portfolio/Building";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Building", () => {
  it("renders the section header", () => {
    render(<Building />);
    expect(screen.getByText("07 / Status")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Currently");
  });

  it("renders the three status cards", () => {
    render(<Building />);
    for (const title of ["Building", "Learning", "Right now"]) {
      expect(screen.getByRole("heading", { level: 3, name: title })).toBeInTheDocument();
    }
  });

  it("mentions AegisStack in the building card", () => {
    render(<Building />);
    expect(screen.getByText(/AegisStack — a DevSecOps assistant/)).toBeInTheDocument();
  });

  it("lists the learning topics", () => {
    render(<Building />);
    expect(screen.getByText(/DevSecOps & pipeline security/)).toBeInTheDocument();
    expect(screen.getByText(/Kubernetes & container hardening/)).toBeInTheDocument();
    expect(screen.getByText(/AI & cloud security fundamentals/)).toBeInTheDocument();
  });

  it("shows current stats", () => {
    render(<Building />);
    for (const stat of ["TryHackMe rank", "Open Source", "Hackathon finals"]) {
      expect(screen.getByText(stat)).toBeInTheDocument();
    }
    expect(screen.getByText("Top 1%")).toBeInTheDocument();
    expect(screen.getByText("2x")).toBeInTheDocument();
  });

  it("does not duplicate a learn/now card as the building card", async () => {
    const items = [
      {
        id: 1,
        kind: "building",
        title: "Learning only",
        subtitle: "",
        description: "",
        url: "",
        image: "",
        tags: [],
        meta: { card: "learn", lines: ["Thing"] },
        sort_order: 1,
        is_visible: true,
      },
      {
        id: 2,
        kind: "building",
        title: "Now only",
        subtitle: "",
        description: "",
        url: "",
        image: "",
        tags: [],
        meta: { card: "now", stats: [{ l: "metric", v: "1" }] },
        sort_order: 2,
        is_visible: true,
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: unknown) =>
        String(url).includes("/api/content")
          ? { ok: true, json: async () => ({ items, source: "db" }) }
          : { ok: true, json: async () => ({ settings: {} }) },
      ),
    );
    render(<Building />);
    expect(await screen.findByRole("heading", { name: "Learning only" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Now only" })).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { name: "Learning only" })).toHaveLength(1);
  });
});
