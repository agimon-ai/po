export interface MascotMarkProps {
  size?: number;
  className?: string;
}

/** The same calm koala used by the favicon, decorative beside the Po wordmark. */
export function MascotMark({ size = 24, className }: MascotMarkProps) {
  return (
    <img
      src="/favicon.svg"
      width={size}
      height={size}
      className={className}
      alt=""
      aria-hidden="true"
      draggable={false}
    />
  );
}
