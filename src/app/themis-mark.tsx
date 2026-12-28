const THEMIS_T_PATH =
  "M15 15L47.18 15L56.68 24.5L53.29 27.89L45.3 19.89L15 19.89ZM53.01 15L85 15L85 19.89L54.7 19.89L51.41 16.6ZM15 24.78L39.84 24.78L34.95 29.68L15 29.68ZM37.77 29.68L45.01 22.43L48.49 25.91L42.66 31.75L42.66 85L37.77 85ZM59.22 24.78L85 24.78L85 29.68L61.1 29.68L54.52 36.26L51.13 32.88ZM46.52 30.9L52.45 36.83L52.45 85L47.55 85L47.55 38.52L44.35 35.32L44.35 33.06ZM62.23 31.37L62.23 85L57.34 85L57.34 36.26Z";

export function ThemisMark({ className, title }: { className?: string; title?: string }) {
  return (
    <svg
      className={`themis-mark${className ? ` ${className}` : ""}`}
      viewBox="0 0 100 100"
      fill="currentColor"
      role={title ? "img" : undefined}
      aria-label={title}
      aria-hidden={title ? undefined : true}
    >
      <path d={THEMIS_T_PATH} />
    </svg>
  );
}

export function ThemisWordmark({ className }: { className?: string }) {
  return <span className={`themis-wordmark${className ? ` ${className}` : ""}`}>THEMIS</span>;
}
