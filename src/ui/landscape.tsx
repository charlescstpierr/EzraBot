import { useId } from "react";
import "./landscape.css";

/** Fill and path of each layer, from the far hills to the near shore. */
const LAND: [string, string][] = [
  ["#e7a67d", "M0 54Q100 1 170 43T300 72L345 61 448 102 572 55 680 56V135H0"],
  ["#88a790", "M0 44Q94 16 194 75L264 62 398 110 525 81 635 33 680 35V138H0"],
  ["#487c72", "M0 32L120 67 159 65 346 117H0M487 112L627 74 680 50V122"],
  ["#84bab1", "M0 106H680V178H0"],
  [
    "#ffe4a5",
    "M396 111H476L438 116H459L390 123H434L414 129H334L385 123H369L432 115Z",
  ],
  ["#225e54", "M0 59Q112 75 182 112L284 123H0M680 83L544 113 680 116"],
  [
    "#154b41",
    "M0 155L91 132 318 149 372 178H0M680 103L587 129 522 133 485 148 359 167 332 178H680",
  ],
  ["#10382f", "M680 122L545 151 489 178H680"],
];
const FIRS: [number, number, number][] = [
  [30, 33, 2.9],
  [70, 70, 2],
  [108, 97, 1.4],
  [144, 104, 1],
  [664, 26, 2],
  [628, 56, 1.5],
  [608, 78, 1],
];
const LIGHTHOUSE: [string, string][] = [
  ["#fff5de", "M521 132L530 62H546L556 132ZM558 107H597V126H558Z"],
  [
    "#da5d38",
    "M527 84H549L552 101H525ZM525 54L538 43 551 54ZM551 107L564 94H589L601 107Z",
  ],
  [
    "#233f3c",
    "M524 62H552V66H524ZM530 54H546V62H530ZM534 117H542V132H534ZM566 113H573V124H566ZM581 113H588V119H581Z",
  ],
  ["#ffdd74", "M534 55H542V61H534Z"],
];

/** The fixed river landscape of the 15 December prototype. Decoration only: it says nothing about the content. */
export function Landscape({ className }: { className?: string }) {
  const id = `ez-land${useId().replace(/\W/g, "")}`;
  const sky = `${id}-sky`,
    fir = `${id}-fir`;
  return (
    <svg
      className={className ? `ez-landscape ${className}` : "ez-landscape"}
      viewBox="0 0 680 178"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={sky} x2="0" y2="1">
          <stop stopColor="#ffd9a0" />
          <stop offset="1" stopColor="#fff0cf" />
        </linearGradient>
        <g id={fir}>
          <path d="M0 0L-6 17H-3L-10 30H-6L-13 44H13L6 30H10L3 17H6Z" />
        </g>
      </defs>
      <path fill={`url(#${sky})`} d="M0 0H680V178H0Z" />
      <circle cx="429" cy="76" r="51" fill="#ff9660" />
      {LAND.map(([fill, d]) => (
        <path key={d} fill={fill} d={d} />
      ))}
      <g fill="#103d35">
        {FIRS.map(([x, y, scale]) => (
          <use
            key={`${x}-${y}`}
            href={`#${fir}`}
            transform={`translate(${x} ${y}) scale(${scale})`}
          />
        ))}
      </g>
      {LIGHTHOUSE.map(([fill, d]) => (
        <path key={d} fill={fill} d={d} />
      ))}
      <path
        d="M278 35q9 0 12 6 5-8 13-7m15 14q6 0 9 4 4-6 10-5M244 49q6 0 8 4 4-6 9-5"
        fill="none"
        stroke="#364d3d"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M202 131h55m22 4h48m122 0h34m-140 10h36m-161-36h23"
        stroke="#eff9d8"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}
