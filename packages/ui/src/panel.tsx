import type { HTMLAttributes, ReactNode } from "react";

export interface PanelProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
}

export function Panel({ className = "", children, ...props }: PanelProps) {
  return (
    <div className={`pd-panel ${className}`.trim()} {...props}>
      {children}
    </div>
  );
}
