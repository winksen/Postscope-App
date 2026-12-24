/** Where each line starts, and how far it swings, in the drawing's own units. */
const LINES = Array.from({ length: 11 }, (_, index) => ({ y: 40 + index * 56, swing: 46 + (index % 3) * 14 }))

/** Thin grey wavy lines behind the hero. Decorative, and faded out towards the block below. */
export function HeroWaves() {
  return (
    <svg
      viewBox="0 0 1440 640"
      preserveAspectRatio="none"
      aria-hidden="true"
      focusable="false"
      className="pointer-events-none absolute inset-x-0 top-0 h-[44rem] w-full text-foreground opacity-[0.07] mask-b-from-55%"
    >
      {LINES.map(({ y, swing }) => (
        <path
          key={y}
          d={`M-20 ${y} C 220 ${y - swing}, 480 ${y + swing}, 730 ${y} S 1220 ${y - swing}, 1460 ${y}`}
          fill="none"
          stroke="currentColor"
          strokeWidth="1.25"
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  )
}
