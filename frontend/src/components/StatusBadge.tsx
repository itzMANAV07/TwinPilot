import React from "react";
import type { SemanticTone } from "./statusUtils";

export const StatusIcon: React.FC<{ tone: SemanticTone; size?: number }> = ({
  tone,
  size = 14,
}) => {
  if (tone === "pass") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className="status-icon"
      >
        <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.75" />
        <path
          d="M4.8 8.2L7 10.4L11.4 5.8"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (tone === "warn") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className="status-icon"
      >
        <path
          d="M8 2L14.5 13.5H1.5L8 2Z"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinejoin="round"
        />
        <path d="M8 6.2V9.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
        <circle cx="8" cy="11.7" r="0.85" fill="currentColor" />
      </svg>
    );
  }
  if (tone === "block") {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden="true"
        className="status-icon"
      >
        <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.75" />
        <path
          d="M5.4 5.4L10.6 10.6M10.6 5.4L5.4 10.6"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="status-icon"
    >
      <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.7" />
      <circle cx="8" cy="8" r="2" fill="currentColor" />
    </svg>
  );
};
