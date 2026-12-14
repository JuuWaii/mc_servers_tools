// 原创几何 SVG 图标（本项目自绘，MIT 随项目许可；不使用/不导出 Apple SF Symbols 资源）。
// 统一 16×16 viewBox、stroke=currentColor，避免引入图标包与许可风险。
import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function base({ size = 16, ...rest }: IconProps) {
  return {
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
    focusable: false,
    ...rest,
  };
}

export function IconClock(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.5V8l2.25 1.5" />
    </svg>
  );
}

export function IconPlus(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M8 3.5v9M3.5 8h9" />
    </svg>
  );
}

export function IconPlay(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M5 3.5l7 4.5-7 4.5z" />
    </svg>
  );
}

export function IconStop(props: IconProps) {
  return (
    <svg {...base(props)}>
      <rect x="4" y="4" width="8" height="8" rx="1" />
    </svg>
  );
}

export function IconTerminal(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M3 3.5h10v9H3z" />
      <path d="M5 6.5l2 1.5-2 1.5M8.5 10h2.5" />
    </svg>
  );
}

export function IconCube(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M8 2l5 2.8v6.4L8 14l-5-2.8V4.8z" />
      <path d="M3 4.8L8 7.6l5-2.8M8 7.6V14" />
    </svg>
  );
}

export function IconSliders(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M3 5h10M3 11h10" />
      <circle cx="6" cy="5" r="1.6" />
      <circle cx="10" cy="11" r="1.6" />
    </svg>
  );
}

export function IconArchive(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M3 5h10v8H3zM2 3h12v2H2z" />
      <path d="M6.5 8h3" />
    </svg>
  );
}

export function IconTasks(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M3 4.5l1.5 1.5L7 3.5M3 9.5l1.5 1.5L7 8.5M9 5h4M9 10h4" />
    </svg>
  );
}

export function IconGear(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.5v1.4M8 12.1v1.4M2.5 8h1.4M12.1 8h1.4M4.1 4.1l1 1M10.9 10.9l1 1M11.9 4.1l-1 1M5.1 10.9l-1 1" />
    </svg>
  );
}

export function IconSearch(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="7" cy="7" r="3.6" />
      <path d="M9.7 9.7L13 13" />
    </svg>
  );
}

export function IconSun(props: IconProps) {
  return (
    <svg {...base(props)}>
      <circle cx="8" cy="8" r="3" />
      <path d="M8 2v1.4M8 12.6V14M2 8h1.4M12.6 8H14M3.8 3.8l1 1M11.2 11.2l1 1M12.2 3.8l-1 1M4.8 11.2l-1 1" />
    </svg>
  );
}

export function IconMoon(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M12.5 9.5A5.2 5.2 0 016.5 3.5a5.2 5.2 0 106 6z" />
    </svg>
  );
}

export function IconRefresh(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M3 8a5 5 0 018.5-3.5L13 6M13 8a5 5 0 01-8.5 3.5L3 10" />
      <path d="M13 3v3H10M3 13V10h3" />
    </svg>
  );
}

export function IconShield(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M8 2l5 2v4c0 3-2.2 4.8-5 6-2.8-1.2-5-3-5-6V4z" />
      <path d="M6 8l1.5 1.5L10.5 6.5" />
    </svg>
  );
}

export function IconX(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

export function IconCheck(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M3.5 8.5L6.5 11.5 12.5 5" />
    </svg>
  );
}

export function IconAlert(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M8 2.5l6 11H2z" />
      <path d="M8 6.5v3M8 11.5v.5" />
    </svg>
  );
}

export function IconChevronRight(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M6 3.5L10.5 8 6 12.5" />
    </svg>
  );
}

export function IconExternal(props: IconProps) {
  return (
    <svg {...base(props)}>
      <path d="M9 3h4v4M13 3l-6 6" />
      <path d="M11 9v3.5H3.5V5H7" />
    </svg>
  );
}

export function IconServers(props: IconProps) {
  return <svg {...base(props)}>
    <rect x="1.5" y="2" width="13" height="5" rx="1.5" />
    <rect x="1.5" y="9" width="13" height="5" rx="1.5" />
    <path d="M4 4.5h.5M4 11.5h.5M8 4.5h4M8 11.5h4" />
  </svg>;
}

export function IconImport(props: IconProps) {
  return <svg {...base(props)}><path d="M8 2v8M4.5 6.5L8 10l3.5-3.5M2 10v3a1 1 0 001 1h10a1 1 0 001-1v-3" /></svg>;
}

export function IconCoffee(props: IconProps) {
  return <svg {...base(props)}><path d="M2 6h9v3a4 4 0 01-4 4H6a4 4 0 01-4-4zM11 6h1.5a2 2 0 010 4H11M4 2v1.5M7 2v1.5M10 2v1.5" /></svg>;
}

export function IconStore(props: IconProps) {
  return <svg {...base(props)}><path d="M2 6l1.5-4h9L14 6a2 2 0 01-4 0 2 2 0 01-4 0 2 2 0 01-4 0zM3 8v6h10V8M6 14v-4h4v4" /></svg>;
}

export function IconTranslate(props: IconProps) {
  return <svg {...base(props)}><path d="M1 4h8M5 2v2m2 0q-1 5-5 7M3 6q1 2 3 3M8 14l3.5-9 3.5 9m-5.7-3h4.4" /></svg>;
}

export function IconMenu(props: IconProps) {
  return <svg {...base(props)}><path d="M2 3.5h12M2 8h12M2 12.5h12" /></svg>;
}

export function IconMonitor(props: IconProps) {
  return <svg {...base(props)}><rect x="1.5" y="2" width="13" height="9" rx="1.5" /><path d="M8 11v3m-3 0h6" /></svg>;
}

export function IconDownload(props: IconProps) {
  return <svg {...base(props)}>
    <circle cx="8" cy="8" r="6.5" /><path d="M8 4.5V11m-2.75-2.75L8 11l2.75-2.75" />
  </svg>;
}
