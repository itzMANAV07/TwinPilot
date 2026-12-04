import React, { useEffect, useRef, useState } from "react";

interface FadeContentProps {
  children: React.ReactNode;
  className?: string;
  delayMs?: number;
  threshold?: number;
}

/** Small, reduced-motion-aware reveal adapted from React Bits' FadeContent. */
export const FadeContent: React.FC<FadeContentProps> = ({
  children,
  className = "",
  delayMs = 0,
  threshold = 0.1,
}) => {
  const contentRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const element = contentRef.current;
    if (!element) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (reducedMotion.matches || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        setVisible(true);
        observer.disconnect();
      },
      { threshold }
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [threshold]);

  return (
    <div
      ref={contentRef}
      className={`rb-fade-content ${visible ? "is-visible" : ""} ${className}`.trim()}
      style={{ "--rb-fade-delay": `${Math.max(0, delayMs)}ms` } as React.CSSProperties}
    >
      {children}
    </div>
  );
};
