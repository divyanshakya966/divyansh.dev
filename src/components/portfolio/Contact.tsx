import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Section } from "./Section";
import { Magnetic } from "./Magnetic";
import { Reveal } from "./Reveal";
import { ArrowUpRight, Check, Copy, Github, Linkedin, Mail, Send } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { useSiteSettings } from "@/hooks/use-content";
import { isSectionVisible } from "@/lib/settings";
import { safeHref } from "@/lib/utils";

declare global {
  interface Window {
    turnstile?: {
      render: (
        container: HTMLElement,
        options: {
          sitekey: string;
          theme?: "light" | "dark" | "auto";
          size?: "normal" | "compact";
          callback?: (token: string) => void;
          "expired-callback"?: () => void;
          "error-callback"?: () => void;
        },
      ) => string;
      reset: (widgetId?: string) => void;
      remove: (widgetId?: string) => void;
    };
    onTurnstileLoad?: () => void;
  }
}

const DEFAULT_EMAIL = "divyanshakya.dev@gmail.com";
const DEFAULT_GITHUB = "https://github.com/divyanshakya966";
const DEFAULT_LINKEDIN = "https://www.linkedin.com/in/divyanshakya966";
const TURNSTILE_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

/** Cloudflare Turnstile widget — renders only when a site key is configured. */
function Turnstile({
  siteKey,
  onToken,
  onError,
}: {
  siteKey: string;
  onToken: (t: string) => void;
  onError: () => void;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const tokenRef = useRef(onToken);
  const errorRef = useRef(onError);

  useEffect(() => {
    tokenRef.current = onToken;
    errorRef.current = onError;
  }, [onToken, onError]);

  useEffect(() => {
    let widgetId: string | undefined;
    let cancelled = false;
    let failTimer: ReturnType<typeof setTimeout> | undefined;
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    let script: HTMLScriptElement | null = null;
    let existing: HTMLScriptElement | null = null;

    const clearTimers = () => {
      if (failTimer) clearTimeout(failTimer);
      if (probeTimer) clearTimeout(probeTimer);
    };
    const fail = () => {
      if (cancelled) return;
      clearTimers();
      errorRef.current();
    };
    const renderWidget = () => {
      if (cancelled || !boxRef.current || !window.turnstile || widgetId !== undefined) return;
      clearTimers();
      widgetId = window.turnstile.render(boxRef.current, {
        sitekey: siteKey,
        theme: "dark",
        size: "compact",
        callback: (t) => tokenRef.current(t),
        "expired-callback": () => tokenRef.current(""),
        "error-callback": () => {
          tokenRef.current("");
          errorRef.current();
        },
      });
    };

    if (window.turnstile) {
      renderWidget();
    } else {
      existing = document.querySelector<HTMLScriptElement>(`script[src="${TURNSTILE_SRC}"]`);
      if (!existing) {
        script = document.createElement("script");
        script.src = TURNSTILE_SRC;
        script.async = true;
        script.defer = true;
        script.onload = renderWidget;
        script.onerror = () => {
          script?.remove();
          fail();
        };
        document.head.appendChild(script);
      } else {
        existing.addEventListener("load", renderWidget, { once: true });
        // Script may already be loaded with render pending.
        probeTimer = setTimeout(renderWidget, 500);
      }
      failTimer = setTimeout(fail, 10_000);
    }

    return () => {
      cancelled = true;
      clearTimers();
      existing?.removeEventListener("load", renderWidget);
      try {
        if (widgetId !== undefined) window.turnstile?.remove(widgetId);
      } catch {
        // widget teardown is best-effort
      }
    };
  }, [siteKey]);

  return <div ref={boxRef} className="min-h-[65px]" aria-label="Spam check" />;
}

export function Contact() {
  const [sending, setSending] = useState(false);
  const [copied, setCopied] = useState(false);
  const [captchaToken, setCaptchaToken] = useState("");
  const [captchaKey, setCaptchaKey] = useState(0);
  const [captchaError, setCaptchaError] = useState(false);
  const handleCaptchaError = useCallback(() => {
    setCaptchaToken("");
    setCaptchaError(true);
  }, []);
  const { settings } = useSiteSettings();
  const emailRaw = (settings.contact_email ?? "").trim();
  const email = emailRaw.includes("@") ? emailRaw : DEFAULT_EMAIL;
  const github = safeHref(settings.social_github ?? "", DEFAULT_GITHUB) || DEFAULT_GITHUB;
  const linkedin = safeHref(settings.social_linkedin ?? "", DEFAULT_LINKEDIN) || DEFAULT_LINKEDIN;
  const status = settings.contact_status?.trim() || "AVAILABLE · Bhopal, India";
  const blurb =
    settings.contact_blurb?.trim() ||
    "Open to Cybersecurity and DevSecOps internships, hackathons and meaningful OSS work.";
  const turnstileKey = (settings.turnstile_site_key ?? "").trim();

  if (!isSectionVisible(settings, "contact")) return null;

  const copyEmail = async () => {
    try {
      await navigator.clipboard.writeText(email);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = email;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setCopied(true);
    toast.success("Email copied to clipboard");
    window.setTimeout(() => setCopied(false), 1600);
  };

  const onSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const formData = new FormData(form);

    if (turnstileKey && captchaError) {
      toast.error("The spam check couldn't load. Retry it, then send your message.");
      return;
    }
    if (turnstileKey && !captchaToken) {
      toast.error("Please complete the captcha first.");
      return;
    }

    const payload = {
      name: String(formData.get("name") ?? "").trim(),
      email: String(formData.get("email") ?? "").trim(),
      message: String(formData.get("message") ?? "").trim(),
      company: String(formData.get("company") ?? "").trim(),
      ...(turnstileKey ? { "cf-turnstile-response": captchaToken } : {}),
    };

    setSending(true);
    try {
      const response = await fetch("/api/contact", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        let detail = "";
        try {
          const data = await response.json();
          if (data && typeof data.error === "string") detail = data.error;
        } catch {
          // non-JSON error body — use generic message
        }
        if (response.status === 429) {
          throw new Error(detail || "Too many requests — please try again later.");
        }
        throw new Error(detail || "Unable to send message right now");
      }

      form.reset();
      setCaptchaToken("");
      setCaptchaError(false);
      setCaptchaKey((k) => k + 1);
      toast.success("Message received — I'll get back to you soon.");
    } catch (err) {
      // Turnstile tokens are single-use; remount so the next attempt gets a
      // fresh challenge instead of re-posting a spent token.
      if (turnstileKey) {
        setCaptchaToken("");
        setCaptchaKey((k) => k + 1);
      }
      toast.error(
        err instanceof Error ? err.message : "Couldn't send message. Please try again in a moment.",
      );
    } finally {
      setSending(false);
    }
  };

  return (
    <Section
      id="contact"
      eyebrow="11 / Contact"
      title={
        <>
          Let's <span className="text-gradient">build</span> something.
        </>
      }
      description="Open to internships, hackathons and open source collaborations."
    >
      <div className="grid lg:grid-cols-5 gap-6">
        <Reveal variant="up" className="lg:col-span-3">
          <form
            onSubmit={onSubmit}
            className="glass rounded-2xl p-6 sm:p-8 space-y-4 h-full transition-colors focus-within:border-white/20"
          >
            <div className="grid sm:grid-cols-2 gap-4">
              <Field label="Name" name="name" required />
              <Field label="Email" name="email" type="email" required />
            </div>
            <div>
              <label
                htmlFor="message"
                className="text-xs font-mono uppercase tracking-widest text-muted-foreground"
              >
                Message
              </label>
              <textarea
                name="message"
                id="message"
                required
                maxLength={5000}
                rows={5}
                className="mt-2 w-full rounded-xl bg-background/40 border border-border px-4 py-3 text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary/40 transition resize-none"
                placeholder="Tell me about the role, hackathon, or project..."
              />
            </div>
            <input
              type="text"
              name="company"
              tabIndex={-1}
              autoComplete="off"
              className="hidden"
              aria-hidden="true"
            />
            <div className="flex flex-wrap items-center gap-3 pt-2">
              {turnstileKey && (
                <Turnstile
                  key={captchaKey}
                  siteKey={turnstileKey}
                  onToken={setCaptchaToken}
                  onError={handleCaptchaError}
                />
              )}
              {turnstileKey && captchaError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
                >
                  Spam check unavailable.
                  <button
                    type="button"
                    onClick={() => {
                      setCaptchaError(false);
                      setCaptchaToken("");
                      setCaptchaKey((k) => k + 1);
                    }}
                    className="underline hover:text-foreground"
                  >
                    Retry
                  </button>
                </div>
              )}
              <Magnetic strength={0.25} max={10}>
                <motion.button
                  type="submit"
                  disabled={sending}
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.97 }}
                  className="inline-flex items-center gap-2 rounded-xl px-5 py-3 text-sm font-medium text-primary-foreground bg-gradient-to-r from-cyan to-violet shadow-glow disabled:opacity-60"
                >
                  <Send size={15} /> {sending ? "Sending..." : "Send message"}
                </motion.button>
              </Magnetic>
              <Magnetic strength={0.25} max={10}>
                <motion.a
                  href="/resume/Divyansh_Shakya_Resume_Digital.pdf"
                  target="_blank"
                  rel="noreferrer noopener"
                  whileHover={{ scale: 1.02 }}
                  whileTap={{ scale: 0.97 }}
                  className="inline-flex items-center gap-2 rounded-xl px-5 py-3 text-sm font-medium glass hover:bg-muted"
                >
                  <ArrowUpRight size={15} /> Resume
                </motion.a>
              </Magnetic>
            </div>
          </form>
        </Reveal>

        <Reveal variant="up" delay={0.1} className="lg:col-span-2">
          <div className="space-y-3 h-full">
            <SocialLink href={`mailto:${email}`} icon={Mail} label="Email" sub={email} />
            <SocialLink
              href={github}
              icon={Github}
              label="GitHub"
              sub={`@${github.split("/").filter(Boolean).pop() ?? "divyanshakya966"}`}
            />
            <SocialLink
              href={linkedin}
              icon={Linkedin}
              label="LinkedIn"
              sub={linkedin.includes("/in/") ? `in/${linkedin.split("/in/")[1]}` : "LinkedIn"}
            />
            <div className="glass rounded-2xl p-5 mt-2">
              <div className="flex items-center gap-2 text-xs font-mono text-muted-foreground">
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full rounded-full bg-white opacity-75 animate-ping" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-white" />
                </span>
                {status}
              </div>
              <p className="mt-2 text-sm text-muted-foreground">{blurb}</p>
              <button
                onClick={copyEmail}
                className="mt-4 inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/[0.04] px-3 py-2 font-mono text-xs text-muted-foreground hover:text-foreground hover:border-white/25 transition-colors"
              >
                <AnimatePresence mode="wait" initial={false}>
                  <motion.span
                    key={copied ? "check" : "copy"}
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -6 }}
                    transition={{ duration: 0.15 }}
                    className="inline-flex items-center gap-2"
                  >
                    {copied ? <Check size={13} /> : <Copy size={13} />}
                    {copied ? "Copied!" : email}
                  </motion.span>
                </AnimatePresence>
              </button>
            </div>
          </div>
        </Reveal>
      </div>
    </Section>
  );
}

function Field({
  label,
  name,
  type = "text",
  required,
}: {
  label: string;
  name: string;
  type?: string;
  required?: boolean;
}) {
  return (
    <div>
      <label
        htmlFor={name}
        className="text-xs font-mono uppercase tracking-widest text-muted-foreground"
      >
        {label}
      </label>
      <input
        id={name}
        name={name}
        type={type}
        required={required}
        maxLength={name === "email" ? 254 : 120}
        className="mt-2 w-full rounded-xl bg-background/40 border border-border px-4 py-3 text-base sm:text-sm focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary/40 transition"
      />
    </div>
  );
}

function SocialLink({
  href,
  icon: Icon,
  label,
  sub,
}: {
  href: string;
  icon: LucideIcon;
  label: string;
  sub: string;
}) {
  const isMailTo = href.startsWith("mailto:");
  return (
    <a
      href={href}
      target={isMailTo ? undefined : "_blank"}
      rel={isMailTo ? undefined : "noreferrer noopener"}
      className="group flex items-center gap-4 glass rounded-2xl p-4 transition-all duration-300 hover:shadow-glow hover:-translate-y-0.5 hover:border-white/20"
    >
      <div className="grid place-items-center h-11 w-11 rounded-xl bg-white/[0.06] border border-white/10 transition-transform duration-300 group-hover:scale-110">
        <Icon size={18} />
      </div>
      <div className="min-w-0">
        <div className="text-sm font-semibold">{label}</div>
        <div className="text-xs text-muted-foreground truncate">{sub}</div>
      </div>
      <span className="ml-auto text-xs text-muted-foreground group-hover:text-foreground group-hover:translate-x-1 transition-all">
        →
      </span>
    </a>
  );
}
