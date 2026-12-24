/**
 * Small drawings for the landing page blocks. Each one shows what its block is about. They are decorative (the text beside
 * them says the same), use made-up values, and take their surfaces from the theme.
 */
import type { ReactNode } from 'react'

function Art({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 240 120" className="h-36 w-full" aria-hidden="true" focusable="false">
      {children}
    </svg>
  )
}

const PANEL = 'fill-card'
const LINE = 'fill-secondary'
const CODE = 'fill-foreground text-[11px]'
const WHITE = 'fill-white text-[10px] font-bold'
const RED = 'fill-red-600 dark:fill-red-500'
const AMBER = 'fill-amber-500 dark:fill-amber-400'
const GREEN = 'fill-emerald-600 dark:fill-emerald-500'
const BLUE = 'fill-sky-600 dark:fill-sky-500'
const VIOLET = 'fill-violet-600 dark:fill-violet-500'

export function SecretsArt() {
  return (
    <Art>
      <rect x="16" y="18" width="208" height="84" rx="10" className={PANEL} />
      <rect x="30" y="32" width="54" height="7" rx="3.5" className={LINE} />
      <rect x="30" y="50" width="180" height="24" rx="6" className="fill-red-500/15" />
      <text x="40" y="66" className={CODE}>
        password:
      </text>
      {[104, 116, 128, 140, 152].map((x) => (
        <circle key={x} cx={x} cy="62" r="4" className={RED} />
      ))}
      <rect x="30" y="84" width="110" height="7" rx="3.5" className={LINE} />
      {/* Drawn lying flat with the bow at the origin, then tilted so the teeth point down and to the left. */}
      <g transform="translate(192 80) rotate(-35)">
        <rect x="-48" y="-4" width="38" height="8" rx="3" className={AMBER} />
        <rect x="-46" y="2" width="7" height="12" rx="2" className={AMBER} />
        <rect x="-35" y="2" width="7" height="9" rx="2" className={AMBER} />
        <circle r="16" className={AMBER} />
        <circle cx="4" r="5.5" className={PANEL} />
      </g>
    </Art>
  )
}

export function AuthArt() {
  return (
    <Art>
      <rect x="14" y="44" width="132" height="34" rx="9" className={PANEL} />
      <rect x="22" y="52" width="50" height="18" rx="9" className="fill-red-700" />
      <text x="47" y="64.5" textAnchor="middle" className={WHITE}>
        DELETE
      </text>
      <text x="80" y="65" className={CODE}>
        /users/7
      </text>
      <path d="M150 61 h20" className="stroke-muted-foreground" strokeWidth="3" strokeDasharray="4 4" fill="none" />
      {/* An open shackle: the request reaches the data with nothing in the way. */}
      <path
        d="M186 56 V40 a15 15 0 0 1 30 0 v6"
        fill="none"
        strokeWidth="7"
        strokeLinecap="round"
        className="stroke-amber-500 dark:stroke-amber-400"
      />
      <rect x="176" y="56" width="42" height="34" rx="8" className={AMBER} />
      <circle cx="197" cy="70" r="5" className={PANEL} />
      <rect x="195" y="72" width="4" height="9" rx="2" className={PANEL} />
    </Art>
  )
}

export function VariablesArt() {
  return (
    <Art>
      <rect x="28" y="14" width="184" height="32" rx="9" className={PANEL} />
      <text x="120" y="34" textAnchor="middle" className={CODE}>
        http://10.0.4.2/orders
      </text>
      <path d="M120 52 v14 m-7 -7 l7 8 l7 -8" fill="none" strokeWidth="3.5" strokeLinecap="round" className="stroke-muted-foreground" />
      <rect x="28" y="74" width="184" height="32" rx="9" className={PANEL} />
      <rect x="48" y="80" width="88" height="20" rx="10" className={VIOLET} />
      <text x="92" y="94" textAnchor="middle" className="fill-white text-[11px] font-semibold">
        {'{{baseUrl}}'}
      </text>
      <text x="142" y="94" className={CODE}>
        /orders
      </text>
    </Art>
  )
}

export function HygieneArt() {
  return (
    <Art>
      {[14, 52].map((y) => (
        <g key={y}>
          <rect x="22" y={y} width="168" height="30" rx="8" className={PANEL} />
          <rect x="30" y={y + 7} width="34" height="16" rx="8" className="fill-emerald-700" />
          <text x="47" y={y + 18.5} textAnchor="middle" className={WHITE}>
            GET
          </text>
          <text x="72" y={y + 19} className={CODE}>
            Get user
          </text>
          <rect x="136" y={y + 9} width="44" height="12" rx="6" className="fill-amber-500/30" />
        </g>
      ))}
      <rect x="22" y="94" width="120" height="7" rx="3.5" className={LINE} />
      <path d="M208 62 l6 17 l17 6 l-17 6 l-6 17 l-6 -17 l-17 -6 l17 -6 z" className={BLUE} />
      <path d="M212 22 l3.5 9 l9 3.5 l-9 3.5 l-3.5 9 l-3.5 -9 l-9 -3.5 l9 -3.5 z" className={GREEN} />
    </Art>
  )
}

export function ScoreArt() {
  return (
    <Art>
      <path d="M52 96 a48 48 0 0 1 96 0" fill="none" strokeWidth="14" strokeLinecap="round" className="stroke-secondary" />
      <path d="M52 96 a48 48 0 0 1 41 -47.5" fill="none" strokeWidth="14" strokeLinecap="round" className="stroke-amber-500" />
      <text x="100" y="94" textAnchor="middle" className="fill-foreground text-[28px] font-semibold">
        46
      </text>
      <rect x="166" y="34" width="44" height="44" rx="12" className={AMBER} />
      <text x="188" y="65" textAnchor="middle" className="fill-zinc-900 text-[26px] font-bold">
        D
      </text>
      {[
        { y: 92, width: 44, tone: RED },
        { y: 104, width: 26, tone: GREEN },
      ].map((bar) => (
        <g key={bar.y}>
          <rect x="166" y={bar.y} width="56" height="6" rx="3" className={LINE} />
          <rect x="166" y={bar.y} width={bar.width} height="6" rx="3" className={bar.tone} />
        </g>
      ))}
    </Art>
  )
}

export function RepairArt() {
  return (
    <Art>
      <rect x="20" y="16" width="200" height="36" rx="9" className="fill-red-500/15" />
      <circle cx="40" cy="34" r="9" className={RED} />
      <rect x="35" y="32.5" width="10" height="3" rx="1.5" className="fill-white" />
      <text x="58" y="38" className={`${CODE} line-through`}>
        token: 8f3a9c2e71
      </text>
      <rect x="20" y="68" width="200" height="36" rx="9" className="fill-emerald-500/15" />
      <circle cx="40" cy="86" r="9" className={GREEN} />
      <path d="M36 86 l3 3 l6 -6" fill="none" strokeWidth="2.5" strokeLinecap="round" className="stroke-white" />
      <text x="58" y="90" className={CODE}>
        {'token: {{apiToken}}'}
      </text>
    </Art>
  )
}

export function CompareArt() {
  return (
    <Art>
      {[20, 132].map((x, side) => (
        <g key={x}>
          <rect x={x} y="14" width="88" height="92" rx="10" className={PANEL} />
          <rect x={x + 12} y="26" width="44" height="7" rx="3.5" className={LINE} />
          <rect x={x + 12} y="44" width="64" height="10" rx="5" className={LINE} />
          <rect x={x + 12} y="62" width="64" height="10" rx="5" className={side === 0 ? RED : GREEN} />
          <rect x={x + 12} y="80" width="52" height="10" rx="5" className={LINE} />
        </g>
      ))}
      <circle cx="120" cy="60" r="15" className={BLUE} />
      <path
        d="M112 56 h15 m-4 -4 l4 4 l-4 4 M128 65 h-15 m4 -4 l-4 4 l4 4"
        fill="none"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="stroke-white"
      />
    </Art>
  )
}

export function ReportsArt() {
  return (
    <Art>
      <rect x="40" y="10" width="92" height="104" rx="10" className={PANEL} />
      <rect x="54" y="24" width="50" height="8" rx="4" className={LINE} />
      {[
        { x: 56, height: 22, tone: RED },
        { x: 74, height: 34, tone: AMBER },
        { x: 92, height: 16, tone: BLUE },
      ].map((bar) => (
        <rect key={bar.x} x={bar.x} y={80 - bar.height} width="12" height={bar.height} rx="3" className={bar.tone} />
      ))}
      <rect x="54" y="90" width="64" height="6" rx="3" className={LINE} />
      <rect x="54" y="101" width="44" height="6" rx="3" className={LINE} />
      {[
        { label: 'HTML', y: 22, tone: 'fill-sky-700' },
        { label: 'MD', y: 50, tone: 'fill-violet-700' },
        { label: 'SARIF', y: 78, tone: 'fill-emerald-700' },
      ].map((tag) => (
        <g key={tag.label}>
          <path d={`M138 ${tag.y + 11} h16`} strokeWidth="3" strokeLinecap="round" className="stroke-muted-foreground" />
          <rect x="160" y={tag.y} width="52" height="22" rx="7" className={tag.tone} />
          <text x="186" y={tag.y + 15} textAnchor="middle" className={WHITE}>
            {tag.label}
          </text>
        </g>
      ))}
    </Art>
  )
}

export function OpenArt() {
  return (
    <Art>
      {/* A file on its way into the folder. */}
      <path d="M52 52 a8 8 0 0 1 8 -8 h38 l12 12 h70 a8 8 0 0 1 8 8 v40 a8 8 0 0 1 -8 8 H60 a8 8 0 0 1 -8 -8 z" className={LINE} />
      <rect x="86" y="10" width="68" height="76" rx="9" className={PANEL} />
      <rect x="98" y="22" width="44" height="18" rx="9" className="fill-sky-700" />
      <text x="120" y="34.5" textAnchor="middle" className={WHITE}>
        JSON
      </text>
      <rect x="98" y="48" width="36" height="6" rx="3" className={LINE} />
      <rect x="98" y="60" width="44" height="6" rx="3" className={LINE} />
      <rect x="44" y="70" width="152" height="42" rx="9" className={AMBER} />
      <path
        d="M120 80 v20 m-8 -8 l8 9 l8 -9"
        fill="none"
        strokeWidth="4"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="stroke-white"
      />
    </Art>
  )
}

export function FindingsArt() {
  return (
    <Art>
      {[
        { y: 10, tone: RED, width: 96 },
        { y: 45, tone: AMBER, width: 72 },
        { y: 80, tone: BLUE, width: 84 },
      ].map((row) => (
        <g key={row.y}>
          <rect x="24" y={row.y} width="192" height="30" rx="8" className={PANEL} />
          <circle cx="42" cy={row.y + 15} r="7" className={row.tone} />
          <rect x="58" y={row.y + 11.5} width={row.width} height="7" rx="3.5" className={LINE} />
          {[170, 181, 192, 203].map((x) => (
            <circle key={x} cx={x} cy={row.y + 15} r="3" className="fill-muted-foreground" />
          ))}
        </g>
      ))}
    </Art>
  )
}

export function ShareArt() {
  return (
    <Art>
      <rect x="24" y="30" width="60" height="60" rx="14" className={GREEN} />
      <text x="54" y="71" textAnchor="middle" className="fill-white text-[30px] font-bold">
        A
      </text>
      <path
        d="M96 60 h24 m-8 -8 l9 8 l-9 8"
        fill="none"
        strokeWidth="3.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="stroke-muted-foreground"
      />
      <rect x="134" y="14" width="82" height="92" rx="10" className={PANEL} />
      <rect x="146" y="28" width="46" height="8" rx="4" className={LINE} />
      <rect x="146" y="46" width="58" height="6" rx="3" className={LINE} />
      <rect x="146" y="58" width="40" height="6" rx="3" className={LINE} />
      <circle cx="196" cy="88" r="17" className={BLUE} />
      <path
        d="M196 96 v-15 m-6 6 l6 -7 l6 7"
        fill="none"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="stroke-white"
      />
    </Art>
  )
}

export function PrivacyArt() {
  return (
    <Art>
      <rect x="30" y="10" width="180" height="100" rx="11" className={PANEL} />
      {[
        { x: 43, tone: RED },
        { x: 54, tone: AMBER },
        { x: 65, tone: GREEN },
      ].map((dot) => (
        <circle key={dot.x} cx={dot.x} cy="23" r="3.5" className={dot.tone} />
      ))}
      <rect x="80" y="19" width="116" height="8" rx="4" className={LINE} />
      {[46, 66, 86].map((y) => (
        <g key={y}>
          <rect x="44" y={y} width="22" height="10" rx="5" className={VIOLET} />
          <rect x="72" y={y + 1.5} width="44" height="7" rx="3.5" className={LINE} />
        </g>
      ))}
      {/* The shield sits inside the browser window: that is where the checks run. */}
      <path d="M165 40 l27 10 v19 c0 18 -12 29 -27 34 c-15 -5 -27 -16 -27 -34 v-19 z" className={GREEN} />
      <path d="M153 70 l9 9 l16 -17" fill="none" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round" className="stroke-white" />
    </Art>
  )
}

export function InstallArt() {
  return (
    <Art>
      <rect x="30" y="16" width="180" height="88" rx="11" className={PANEL} />
      {[43, 54, 65].map((x) => (
        <circle key={x} cx={x} cy="29" r="3.5" className={LINE} />
      ))}
      <text x="44" y="60" className={CODE}>
        $ npm ci
      </text>
      <text x="44" y="82" className={CODE}>
        $ npm run dev
      </text>
      <circle cx="194" cy="88" r="18" className={GREEN} />
      <path
        d="M194 79 v17 m-7 -7 l7 8 l7 -8"
        fill="none"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="stroke-white"
      />
    </Art>
  )
}

export function BugArt() {
  return (
    <Art>
      <path
        d="M98 45 l-18 -10 M94 66 h-22 M98 85 l-18 12 M142 45 l18 -10 M146 66 h22 M142 85 l18 12"
        fill="none"
        strokeWidth="6"
        strokeLinecap="round"
        className="stroke-muted-foreground"
      />
      <circle cx="120" cy="34" r="17" className={PANEL} />
      <ellipse cx="120" cy="71" rx="28" ry="36" className={RED} />
      <path d="M120 42 v62" strokeWidth="4" className="stroke-white/70" />
      {[
        [108, 62],
        [133, 66],
        [110, 86],
        [131, 89],
      ].map(([x, y]) => (
        <circle key={`${x} ${y}`} cx={x} cy={y} r="4.5" className="fill-white" />
      ))}
    </Art>
  )
}

export function SecurityArt() {
  return (
    <Art>
      <path d="M120 12 l46 17 v30 c0 28 -20 46 -46 55 c-26 -9 -46 -27 -46 -55 v-30 z" className={BLUE} />
      <rect x="103" y="56" width="34" height="27" rx="6" className="fill-white" />
      <path d="M110 56 v-7 a10 10 0 0 1 20 0 v7" fill="none" strokeWidth="5" className="stroke-white" />
      <circle cx="120" cy="69" r="4" className={BLUE} />
    </Art>
  )
}

export function LicenseArt() {
  return (
    <Art>
      <rect x="66" y="10" width="92" height="102" rx="10" className={PANEL} />
      <text x="112" y="40" textAnchor="middle" className="fill-foreground text-[18px] font-bold">
        MIT
      </text>
      <rect x="82" y="52" width="60" height="6" rx="3" className={LINE} />
      <rect x="82" y="66" width="44" height="6" rx="3" className={LINE} />
      <rect x="82" y="80" width="52" height="6" rx="3" className={LINE} />
      <path d="M152 92 l-8 24 l12 -7 l12 7 l-8 -24 z" className={AMBER} />
      <circle cx="156" cy="88" r="18" className={AMBER} />
      <circle cx="156" cy="88" r="8" className={PANEL} />
    </Art>
  )
}
