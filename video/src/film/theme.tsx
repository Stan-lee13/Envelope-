import { loadFont } from "@remotion/fonts";
import {
  AbsoluteFill,
  Easing,
  interpolate,
  random,
  spring,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";

/**
 * The look comes from the product's own stylesheet (app/globals.css): cream
 * paper, kraft envelopes, black ink, a fountain-pen blue and rubber stamps.
 * Paper does not have a dark mode, so neither does the film.
 */
export const C = {
  desk: "#E9E2D3",
  paper: "#F3EEE3",
  sheet: "#FCFAF4",
  ink: "#17140F",
  ink2: "#5B5447",
  ink3: "#8C8475",
  rule: "#D9D0BD",
  rule2: "#C4B9A1",
  kraft: "#E2CC9A",
  kraft2: "#D3BA82",
  kraft3: "#B89C5E",
  kraftInk: "#4A3B19",
  blue: "#1F3FA8",
  blueWash: "#E4E9F7",
  red: "#B5301B",
  redWash: "#F6E2DC",
  green: "#1B6947",
  greenWash: "#DFEDE3",
} as const;

export const F = {
  serif: "Fraunces",
  sans: "Instrument Sans",
  mono: "IBM Plex Mono",
} as const;

export const GRAIN =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='220' height='220'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='2' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 .25 0 0 0 0 .18 0 0 0 0 .06 0 0 0 .09 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E\")";

for (const font of [
  { family: "Fraunces", url: "fonts/fraunces.woff2", weight: "300 900" },
  {
    family: "Fraunces",
    url: "fonts/fraunces-italic.woff2",
    weight: "300 900",
    style: "italic",
  },
  { family: "Instrument Sans", url: "fonts/instrument-sans.woff2", weight: "400 700" },
  { family: "IBM Plex Mono", url: "fonts/plex-mono-400.woff2", weight: "400" },
  { family: "IBM Plex Mono", url: "fonts/plex-mono-500.woff2", weight: "500" },
]) {
  loadFont({ ...font, url: staticFile(font.url) }).catch(() => undefined);
}

export const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
export const EASE_IN_OUT = Easing.bezier(0.77, 0, 0.175, 1);

/** Display type, as the stylesheet sets it: calibrated to Fraunces' soft axis. */
export const display = (size: number): React.CSSProperties => ({
  fontFamily: F.serif,
  fontSize: size,
  fontWeight: 560,
  letterSpacing: "-0.028em",
  lineHeight: 0.98,
  fontVariationSettings: '"opsz" 144, "SOFT" 30',
  color: C.ink,
});

export const displayItalic = (size: number): React.CSSProperties => ({
  ...display(size),
  fontStyle: "italic",
  fontWeight: 420,
  fontVariationSettings: '"opsz" 144, "SOFT" 100',
});

export const mono = (
  size: number,
  color: string = C.ink2,
  weight: number = 500,
): React.CSSProperties => ({
  fontFamily: F.mono,
  fontSize: size,
  fontWeight: weight,
  letterSpacing: "0.14em",
  textTransform: "uppercase",
  color,
  fontVariantNumeric: "tabular-nums",
});

export const sans = (size: number, color: string = C.ink): React.CSSProperties => ({
  fontFamily: F.sans,
  fontSize: size,
  fontWeight: 500,
  letterSpacing: "-0.005em",
  color,
});

/**
 * One entrance: opacity, transform and focus change together, so an element
 * arrives like an object and not like a `div`.
 */
export const useEnter = (start: number, duration = 28) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const local = frame - start;
  const p = spring({
    frame: local,
    fps,
    durationInFrames: duration,
    config: { damping: 200, mass: 0.9 },
  });
  const eased = interpolate(frame, [start, start + duration * 0.7], [0, 1], {
    easing: EASE_OUT,
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return {
    progress: p,
    opacity: eased,
    rise: (1 - p) * 34,
    blur: (1 - eased) * 12,
    scale: 0.965 + p * 0.035,
  };
};

export const enterStyle = (e: ReturnType<typeof useEnter>): React.CSSProperties => ({
  opacity: e.opacity,
  filter: `blur(${e.blur.toFixed(2)}px)`,
  transform: `translateY(${e.rise.toFixed(2)}px) scale(${e.scale.toFixed(4)})`,
});

/** Paper grain that moves every frame: the one layer that is never still. */
export const Grain: React.FC<{ opacity?: number; seed?: number }> = ({
  opacity = 0.55,
  seed = 0,
}) => {
  const frame = useCurrentFrame();
  return (
    <AbsoluteFill
      style={{
        backgroundImage: GRAIN,
        backgroundPosition: `${random(`gx${seed}-${frame}`) * 220}px ${random(
          `gy${seed}-${frame}`,
        ) * 220}px`,
        opacity,
        mixBlendMode: "multiply",
        pointerEvents: "none",
      }}
    />
  );
};

export const Vignette: React.FC<{ strength?: number }> = ({ strength = 0.5 }) => (
  <AbsoluteFill
    style={{
      background: `radial-gradient(120% 90% at 50% 45%, rgba(0,0,0,0) 42%, rgba(46,34,14,${
        strength * 0.32
      }) 100%)`,
      pointerEvents: "none",
    }}
  />
);

/** A warm key light that drifts: the room is lit, not flat. */
export const KeyLight: React.FC<{
  x?: number;
  y?: number;
  drift?: number;
  size?: number;
  intensity?: number;
}> = ({ x = 28, y = 24, drift = 90, size = 90, intensity = 0.55 }) => {
  const frame = useCurrentFrame();
  const dx = Math.sin(frame / 90) * drift;
  const dy = Math.cos(frame / 120) * drift * 0.5;
  return (
    <AbsoluteFill
      style={{
        background: `radial-gradient(${size}% ${size}% at ${x}% ${y}%, rgba(255,246,224,${intensity}) 0%, rgba(255,246,224,0) 62%)`,
        transform: `translate(${dx}px, ${dy}px)`,
        pointerEvents: "none",
      }}
    />
  );
};

/** The sheet of paper the scene is composed on. */
export const Sheet: React.FC<{
  width: number;
  height: number;
  rotate?: number;
  style?: React.CSSProperties;
  children?: React.ReactNode;
  ruled?: boolean;
}> = ({ width, height, rotate = 0, style, children, ruled = false }) => (
  <div
    style={{
      position: "absolute",
      width,
      height,
      background: ruled
        ? `repeating-linear-gradient(to bottom, ${C.sheet} 0px, ${C.sheet} 53px, ${C.rule} 53px, ${C.rule} 54px), ${C.sheet}`
        : C.sheet,
      borderRadius: 3,
      boxShadow:
        "0 1px 0 rgba(255,255,255,0.7) inset, 0 1px 1px rgba(40,28,8,0.06), 0 44px 70px -34px rgba(40,28,8,0.55)",
      transform: `rotate(${rotate}deg)`,
      ...style,
    }}
  >
    {children}
  </div>
);

/** A kraft envelope, drawn once and reused: flap, seams, optional wax seal. */
export const Envelope: React.FC<{
  width: number;
  seal?: number;
  flapOpen?: number;
  label?: string;
  accent?: string;
  style?: React.CSSProperties;
}> = ({ width, seal = 1, flapOpen = 0, label, accent = C.kraftInk, style }) => {
  const h = width * 0.662;
  return (
    <div style={{ position: "relative", width, height: h, ...style }}>
      <svg width={width} height={h} viewBox="0 0 620 410" style={{ display: "block" }}>
        <defs>
          <linearGradient id="kraftBody" x1="0" y1="0" x2="0.35" y2="1">
            <stop offset="0%" stopColor="#EAD7A9" />
            <stop offset="55%" stopColor={C.kraft} />
            <stop offset="100%" stopColor={C.kraft2} />
          </linearGradient>
          <linearGradient id="kraftFlap" x1="0" y1="0" x2="0.2" y2="1">
            <stop offset="0%" stopColor="#EFDFB6" />
            <stop offset="100%" stopColor="#DCC58F" />
          </linearGradient>
          <radialGradient id="wax" cx="0.34" cy="0.28" r="0.85">
            <stop offset="0%" stopColor="#D4482E" />
            <stop offset="62%" stopColor={C.red} />
            <stop offset="100%" stopColor="#8C2414" />
          </radialGradient>
          <filter id="paperShadow" x="-20%" y="-20%" width="140%" height="140%">
            <feDropShadow dx="0" dy="16" stdDeviation="18" floodColor="#3A2A10" floodOpacity="0.28" />
          </filter>
        </defs>

        <g filter="url(#paperShadow)">
          <rect x="3" y="6" width="614" height="398" rx="9" fill="url(#kraftBody)" />
          <rect
            x="3"
            y="6"
            width="614"
            height="398"
            rx="9"
            fill="none"
            stroke={C.kraft3}
            strokeWidth="1.4"
            opacity="0.75"
          />
          <path
            d={`M3 12 L310 ${200 - flapOpen * 120} L617 12`}
            fill="url(#kraftFlap)"
            stroke={C.kraft3}
            strokeWidth="1.2"
            opacity="0.95"
          />
          <path d="M8 400 L250 236" stroke="#B89C5E" strokeWidth="1" opacity="0.35" />
          <path d="M612 400 L370 236" stroke="#B89C5E" strokeWidth="1" opacity="0.35" />
          <rect x="3" y="6" width="614" height="398" rx="9" fill="url(#kraftFlap)" opacity="0.06" />
        </g>

        {label ? (
          <text
            x="310"
            y="300"
            textAnchor="middle"
            fill={accent}
            fontFamily={F.mono}
            fontSize="26"
            fontWeight={500}
            letterSpacing="4"
            opacity="0.8"
          >
            {label}
          </text>
        ) : null}
      </svg>

      {seal > 0 ? (
        <svg
          width={width}
          height={h}
          viewBox="0 0 620 410"
          style={{ position: "absolute", inset: 0 }}
        >
          <g transform={`translate(310 205) rotate(-6) scale(${seal})`}>
            <circle r="52" fill="url(#wax)" opacity="0.95" />
            <circle r="52" fill="none" stroke="#7C1F10" strokeWidth="1.5" opacity="0.55" />
            <circle r="41" fill="none" stroke="#FFFFFF" strokeWidth="1" opacity="0.22" />
            <text
              textAnchor="middle"
              y="17"
              fill="rgba(255,246,235,0.9)"
              fontFamily={F.serif}
              fontSize="49"
              fontWeight={600}
            >
              E
            </text>
          </g>
        </svg>
      ) : null}
    </div>
  );
};

/** A rubber stamp: pressed, rotated, with a shockwave ring and a little ink spatter. */
export const Stamp: React.FC<{
  text: string;
  color?: string;
  size?: number;
  press: number;
  rotate?: number;
  style?: React.CSSProperties;
}> = ({ text, color = C.red, size = 92, press, rotate = -7, style }) => {
  const { fps } = useVideoConfig();
  const p = spring({ frame: press, fps, config: { damping: 14, mass: 0.45 }, durationInFrames: 22 });
  const scale = interpolate(p, [0, 1], [2.1, 1]);
  const opacity = interpolate(press, [0, 3], [0, 1], { extrapolateRight: "clamp" });
  const ring = interpolate(press, [0, 26], [0, 1], { extrapolateRight: "clamp" });
  const ringScale = interpolate(ring, [0, 1], [0.7, 2.4]);
  const ringOpacity = interpolate(ring, [0, 0.35, 1], [0, 0.5, 0]);

  return (
    <div
      style={{
        position: "absolute",
        transform: `rotate(${rotate}deg)`,
        opacity,
        ...style,
      }}
    >
      <div
        style={{
          position: "absolute",
          width: size * 3.2,
          height: size * 1.5,
          left: -size * 1.1,
          top: -size * 0.35,
          borderRadius: "50%",
          border: `2px solid ${color}`,
          transform: `scale(${ringScale})`,
          opacity: ringOpacity,
        }}
      />
      <div
        style={{
          transform: `scale(${scale})`,
          border: `${Math.max(3, size * 0.055)}px solid ${color}`,
          borderRadius: size * 0.1,
          padding: `${size * 0.1}px ${size * 0.26}px`,
          color,
          fontFamily: F.mono,
          fontWeight: 500,
          fontSize: size * 0.42,
          letterSpacing: "0.16em",
          textTransform: "uppercase",
          mixBlendMode: "multiply",
          opacity: 0.92,
          boxShadow: `inset 0 0 0 ${size * 0.02}px rgba(181,48,27,0.18)`,
          whiteSpace: "nowrap",
        }}
      >
        {text}
      </div>
    </div>
  );
};

/** A hand-drawn ink stroke that draws itself under a word. */
export const InkUnderline: React.FC<{
  width: number;
  progress: number;
  color?: string;
  thickness?: number;
}> = ({ width, progress, color = C.blue, thickness = 4 }) => (
  <svg width={width} height={thickness * 3} style={{ display: "block", overflow: "visible" }}>
    <path
      d={`M4 ${thickness * 2} C ${width * 0.22} ${thickness * 0.4}, ${width * 0.62} ${
        thickness * 3.1
      }, ${width - 6} ${thickness * 1.2}`}
      fill="none"
      stroke={color}
      strokeWidth={thickness}
      strokeLinecap="round"
      strokeDasharray={width}
      strokeDashoffset={width * (1 - progress)}
      opacity={0.85}
    />
  </svg>
);

export const Caption: React.FC<{
  children: React.ReactNode;
  style?: React.CSSProperties;
}> = ({ children, style }) => (
  <div style={{ ...displayItalic(40), color: C.ink2, ...style }}>{children}</div>
);
