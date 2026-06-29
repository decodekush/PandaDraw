import type { ReactNode } from "react";

export interface BadgeProps {
  tone?: "accent" | "success" | "warn" | "neutral";
  children: ReactNode;
  className?: string;
}

export function Badge({
  tone = "accent",
  className = "",
  children,
}: BadgeProps) {
  return (
    <span className={`pd-badge pd-badge-${tone} ${className}`.trim()}>
      {children}
    </span>
  );
}
