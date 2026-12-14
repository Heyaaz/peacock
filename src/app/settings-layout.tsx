import type { ReactNode } from "react";

export function SettingsSection({
  title,
  description,
  actions,
  className,
  children,
  plain = false,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
  children: ReactNode;
  plain?: boolean;
}) {
  return (
    <section className={`settings-section${className ? ` ${className}` : ""}`} aria-label={title}>
      <header className="settings-section__head">
        <span>
          <h3>{title}</h3>
          {description && <p>{description}</p>}
        </span>
        {actions && <span className="settings-section__actions">{actions}</span>}
      </header>
      {plain ? children : <div className="settings-panel">{children}</div>}
    </section>
  );
}
