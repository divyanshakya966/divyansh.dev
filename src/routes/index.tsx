import { createFileRoute } from "@tanstack/react-router";
import { Suspense, lazy, useCallback, useEffect, useState } from "react";
import { Toaster } from "@/components/ui/sonner";
import { Nav } from "@/components/portfolio/Nav";
import { AnalyticsBeacon } from "@/components/portfolio/AnalyticsBeacon";
import { Terminal } from "@/components/portfolio/Terminal";
import { useHireMeEgg } from "@/hooks/use-hire-me-egg";
import { SocialPanel } from "@/components/portfolio/SocialPanel";
import { RightPanel } from "@/components/portfolio/RightPanel";
import { BackgroundFX } from "@/components/portfolio/BackgroundFX";
import { Cursor } from "@/components/portfolio/Cursor";
import { WindowScrim } from "@/components/portfolio/WindowScrim";
import { IntroBoot } from "@/components/portfolio/IntroBoot";
import { Hero } from "@/components/portfolio/Hero";
import { About } from "@/components/portfolio/About";
import { Skills } from "@/components/portfolio/Skills";
import { Projects } from "@/components/portfolio/Projects";
import { Experience } from "@/components/portfolio/Experience";
import { Achievements } from "@/components/portfolio/Achievements";
import { Certifications } from "@/components/portfolio/Certifications";
import { Research } from "@/components/portfolio/Research";
import { Blogs } from "@/components/portfolio/Blogs";
import { Testimonials } from "@/components/portfolio/Testimonials";
import { Building } from "@/components/portfolio/Building";
import { Contact } from "@/components/portfolio/Contact";
import { Footer } from "@/components/portfolio/Footer";
import { useReveal } from "@/hooks/use-reveal";
import { site } from "@/lib/site";

// Below-the-fold interactive shell — split out so first paint stays lean.
const CommandPalette = lazy(() =>
  import("@/components/portfolio/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: site.title },
      { name: "description", content: site.description },
      { property: "og:title", content: site.title },
      { property: "og:description", content: site.description },
      { property: "og:url", content: site.url },
      { property: "og:type", content: "website" },
      { property: "og:image", content: site.url + site.image },
      { property: "og:image:alt", content: site.imageAlt },
      { name: "twitter:title", content: site.title },
      { name: "twitter:description", content: site.description },
      { name: "twitter:image", content: site.url + site.image },
      { name: "twitter:image:alt", content: site.imageAlt },
    ],
    links: [{ rel: "canonical", href: site.url }],
  }),
  component: Index,
});

function Index() {
  useHireMeEgg();
  // The boot intro is opt-in (terminal `reboot`, footer, or command palette)
  // and never blocks the initial page load.
  const [introOpen, setIntroOpen] = useState(false);
  const [introClosing, setIntroClosing] = useState(false);
  const [introRun, setIntroRun] = useState(0);
  const handleBootCloseStart = useCallback(() => setIntroClosing(true), []);
  const handleBootDone = useCallback(() => {
    setIntroOpen(false);
    setIntroClosing(true);
  }, []);

  useReveal();

  useEffect(() => {
    const startBoot = () => {
      setIntroClosing(false);
      setIntroRun((n) => n + 1);
      setIntroOpen(true);
    };
    window.addEventListener("site-boot", startBoot);
    window.addEventListener("site-reboot", startBoot);
    return () => {
      window.removeEventListener("site-boot", startBoot);
      window.removeEventListener("site-reboot", startBoot);
    };
  }, []);
  return (
    <main id="main-content" tabIndex={-1} className="relative min-h-screen outline-none">
      <BackgroundFX />
      <Cursor />
      <AnalyticsBeacon />
      <WindowScrim />
      <Suspense fallback={null}>
        <CommandPalette />
      </Suspense>
      <Terminal />
      {introOpen && (
        <IntroBoot key={introRun} onCloseStart={handleBootCloseStart} onDone={handleBootDone} />
      )}
      <Nav />
      <SocialPanel />
      <RightPanel />
      <Hero booted={!introOpen || introClosing} />
      <About />
      <Skills />
      <Projects />
      <Experience />
      <Certifications />
      <Achievements />
      <Building />
      <Research />
      <Blogs />
      <Testimonials />
      <Contact />
      <Footer />
      <Toaster richColors position="bottom-right" />
    </main>
  );
}
