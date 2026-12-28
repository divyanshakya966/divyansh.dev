import { useEffect, useState, type RefObject } from "react";

/** Track whether an element is currently intersecting the viewport. */
export function useInView<T extends Element>(ref: RefObject<T | null>, threshold = 0.05): boolean {
  const [inView, setInView] = useState(true);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setInView(entry.isIntersecting);
      },
      { threshold },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [ref, threshold]);

  return inView;
}
