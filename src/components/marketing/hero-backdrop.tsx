/** Routes between requests, in the drawing's own units. They keep to the edges so they do not run behind the text. */
const ROUTES = [
  'M0 96 H92 a12 12 0 0 1 12 12 V250 a12 12 0 0 1 -12 12 H48',
  'M0 432 H60 a12 12 0 0 1 12 12 V508 a12 12 0 0 0 12 12 H196',
  'M300 520 H428 a12 12 0 0 0 12 -12 V492 a12 12 0 0 1 12 -12 H640',
  'M720 480 H804 a12 12 0 0 1 12 12 V508 a12 12 0 0 0 12 12 H980',
  'M1084 520 H1200 a12 12 0 0 0 12 -12 V492 a12 12 0 0 1 12 -12 H1440',
  'M1440 100 H1360 a12 12 0 0 0 -12 12 V300 a12 12 0 0 0 12 12 H1400',
  'M520 72 H660 a12 12 0 0 1 12 12 V88 a12 12 0 0 0 12 12 H900',
]

const NODES = [
  [48, 262],
  [640, 480],
  [1400, 312],
  [520, 72],
  [900, 100],
] as const

/** Made-up requests sitting on the routes. */
const REQUESTS = [
  { x: 196, y: 520, width: 104, label: 'GET /users' },
  { x: 640, y: 480, width: 80, label: '{{token}}' },
  { x: 980, y: 520, width: 104, label: 'POST /login' },
] as const

/** A faint grey map of connected API requests behind the hero. Decorative, and faded out towards the block below. */
export function HeroBackdrop() {
  return (
    <svg
      viewBox="0 0 1440 640"
      preserveAspectRatio="xMidYMin slice"
      aria-hidden="true"
      focusable="false"
      className="pointer-events-none absolute inset-x-0 top-0 h-[35rem] w-full text-foreground mask-b-from-85%"
    >
      <defs>
        <pattern id="hero-grid" width="40" height="40" patternUnits="userSpaceOnUse">
          <path d="M40 0 H0 V40" fill="none" stroke="currentColor" strokeWidth="1" />
        </pattern>
      </defs>
      <rect width="1440" height="640" fill="url(#hero-grid)" className="opacity-[0.04]" />
      <g className="opacity-[0.16]" fill="none" stroke="currentColor" strokeWidth="1.25">
        {ROUTES.map((route) => (
          <path key={route} d={route} />
        ))}
        {NODES.map(([x, y]) => (
          <circle key={`${x} ${y}`} cx={x} cy={y} r="4" className="fill-background" />
        ))}
        {REQUESTS.map((request) => (
          <rect
            key={request.label}
            x={request.x}
            y={request.y - 13}
            width={request.width}
            height="26"
            rx="13"
            className="fill-background"
          />
        ))}
      </g>
      <g className="fill-current text-[11px] font-medium opacity-30">
        {REQUESTS.map((request) => (
          <text key={request.label} x={request.x + request.width / 2} y={request.y + 4} textAnchor="middle">
            {request.label}
          </text>
        ))}
      </g>
    </svg>
  )
}
