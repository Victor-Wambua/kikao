import type { JSX } from 'preact';

type P = JSX.SVGAttributes<SVGSVGElement>;

const base: P = {
  width: 20,
  height: 20,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  'stroke-width': 2,
  'stroke-linecap': 'round',
  'stroke-linejoin': 'round',
  'aria-hidden': true,
  focusable: 'false',
};

const Svg = (p: P & { children: JSX.Element | JSX.Element[] }) => <svg {...base} {...p} />;

export const Back = (p: P) => (
  <Svg {...p}>
    <path d="M15 5l-7 7 7 7" />
  </Svg>
);
export const Send = (p: P) => (
  <Svg {...p}>
    <path d="M4 12L20 4l-6 16-3-7-7-1z" />
    <path d="M11 13l9-9" />
  </Svg>
);
export const Clock = (p: P) => (
  <Svg {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </Svg>
);
export const Check = (p: P) => (
  <Svg {...p}>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </Svg>
);
export const CheckCheck = (p: P) => (
  <Svg {...p}>
    <path d="M2.5 12.5L7 17l9-10" />
    <path d="M12 15.5l1.5 1.5L22 7" />
  </Svg>
);
export const Alert = (p: P) => (
  <Svg {...p}>
    <path d="M12 4l9 16H3L12 4z" />
    <path d="M12 10v4M12 17.5v.01" />
  </Svg>
);
export const Plus = (p: P) => (
  <Svg {...p}>
    <path d="M12 5v14M5 12h14" />
  </Svg>
);
export const Hash = (p: P) => (
  <Svg {...p}>
    <path d="M5 9h15M4 15h15M10 4L8 20M16 4l-2 16" />
  </Svg>
);
export const Close = (p: P) => (
  <Svg {...p}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Svg>
);
export const Copy = (p: P) => (
  <Svg {...p}>
    <rect x="8" y="8" width="12" height="12" rx="2" />
    <path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2" />
  </Svg>
);
export const Signal = (p: P) => (
  <Svg {...p}>
    <path d="M4 19v-3M9 19v-7M14 19V8M19 19V4" />
  </Svg>
);
export const Link = (p: P) => (
  <Svg {...p}>
    <path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1" />
    <path d="M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1" />
  </Svg>
);
export const ArrowDown = (p: P) => (
  <Svg {...p}>
    <path d="M12 5v14M6 13l6 6 6-6" />
  </Svg>
);
export const Person = (p: P) => (
  <Svg {...p}>
    <circle cx="12" cy="8" r="4" />
    <path d="M4 20c1-4 4-6 8-6s7 2 8 6" />
  </Svg>
);

/** The Kikao mark: a speech bubble with a K, on the brand navy. */
export const Logo = ({ size = 32 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 48 48" role="img" aria-label="Kikao">
    <rect width="48" height="48" rx="12" fill="#14213D" />
    <path
      d="M24 9c-8.3 0-15 5.6-15 12.6 0 3.6 1.8 6.9 4.7 9.2-.3 2.3-1.4 4.3-3 5.7 3.3-.2 6-1.4 7.9-3 1.7.4 3.4.6 5.4.6 8.3 0 15-5.6 15-12.6S32.3 9 24 9z"
      fill="#FCA311"
    />
    <path
      d="M19.5 15.5v12.2M19.5 22.2l8.2-6.7M22.6 21l6.1 6.7"
      stroke="#14213D"
      stroke-width="3"
      stroke-linecap="round"
      stroke-linejoin="round"
      fill="none"
    />
  </svg>
);
