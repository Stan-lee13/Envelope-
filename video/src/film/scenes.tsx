import React from "react";
import {
  AbsoluteFill,
  interpolate,
  spring,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import {
  C,
  Caption,
  EASE_IN_OUT,
  EASE_OUT,
  Envelope,
  F,
  Grain,
  InkUnderline,
  KeyLight,
  Sheet,
  Stamp,
  Vignette,
  display,
  displayItalic,
  enterStyle,
  mono,
  sans,
  useEnter,
} from "./theme";

const clamp = { extrapolateLeft: "clamp", extrapolateRight: "clamp" } as const;

/* ------------------------------------------------------------------ 1. HOOK */
export const Hook: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const card = spring({ frame: frame - 4, fps, config: { damping: 18, mass: 0.9 }, durationInFrames: 32 });
  const cardOpacity = interpolate(frame, [4, 20], [0, 1], clamp);
  const line1 = useEnter(22);
  const line2 = useEnter(40);
  const underline = interpolate(frame, [72, 96], [0, 1], { easing: EASE_IN_OUT, ...clamp });
  const zoom = interpolate(frame, [0, 135], [1, 1.045], { easing: EASE_IN_OUT });

  return (
    <AbsoluteFill style={{ background: C.desk }}>
      <AbsoluteFill style={{ transform: `scale(${zoom})` }}>
        <Sheet
          width={1620}
          height={980}
          rotate={-0.5}
          style={{ left: 150, top: 60 }}
        />
        <KeyLight x={22} y={18} intensity={0.6} size={85} />

        {/* The credential: everything, with no limit written on it. */}
        <div
          style={{
            position: "absolute",
            left: 250,
            top: 400,
            width: 470,
            height: 296,
            borderRadius: 16,
            background: `linear-gradient(148deg, #26221B 0%, ${C.ink} 46%, #0D0B08 100%)`,
            boxShadow: "0 30px 60px -28px rgba(23,20,15,0.75), 0 1px 0 rgba(255,255,255,0.12) inset",
            transform: `translateY(${(1 - card) * 180}px) rotate(${-6 + (1 - card) * 5}deg) scale(${
              0.94 + card * 0.06
            })`,
            opacity: cardOpacity,
            padding: 30,
            boxSizing: "border-box",
          }}
        >
          <div style={{ ...mono(15, "rgba(243,238,227,0.62)"), letterSpacing: "0.22em" }}>
            {`AGENT · CREDENTIAL`}
          </div>
          <div
            style={{
              position: "absolute",
              left: 30,
              bottom: 78,
              width: 58,
              height: 44,
              borderRadius: 6,
              background: "linear-gradient(135deg, #C9A96A, #8E7440)",
              opacity: 0.9,
            }}
          />
          <div
            style={{
              position: "absolute",
              left: 30,
              bottom: 24,
              ...mono(21, "rgba(243,238,227,0.86)", 400),
              letterSpacing: "0.24em",
            }}
          >
            •••• 4242
          </div>
          <div
            style={{
              position: "absolute",
              right: 30,
              bottom: 24,
              ...mono(15, "rgba(243,238,227,0.5)"),
              textAlign: "right",
            }}
          >
            LIMIT · NONE
          </div>
        </div>

        <div style={{ position: "absolute", left: 830, top: 348, width: 900 }}>
          <div style={{ ...mono(19, C.ink2), marginBottom: 30, opacity: line1.opacity }}>
            {`THE CHOICE, TODAY`}
          </div>
          <div style={{ ...display(92), ...enterStyle(line1) }}>
            An agent that can pay
          </div>
          <div style={{ marginTop: 12, ...display(92), ...enterStyle(line2) }}>
            is an agent that can{" "}
            <span style={{ position: "relative", display: "inline-block" }}>
              spend
              <span style={{ position: "absolute", left: 0, bottom: -8 }}>
                <InkUnderline width={250} progress={underline} />
              </span>
            </span>
          </div>
        </div>

        <Stamp text="everything" press={frame - 92} size={86} style={{ left: 1340, top: 640 }} />
      </AbsoluteFill>
      <Grain opacity={0.5} seed={1} />
      <Vignette strength={0.8} />
    </AbsoluteFill>
  );
};

/* ---------------------------------------------------------------- 2. REVEAL */
export const Reveal: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const head = useEnter(8);
  const it = useEnter(22);
  const underline = interpolate(frame, [46, 74], [0, 1], { easing: EASE_IN_OUT, ...clamp });
  const sheet = spring({ frame: frame - 2, fps, config: { damping: 22, mass: 1 }, durationInFrames: 40 });
  const env = spring({ frame: frame - 14, fps, config: { damping: 19, mass: 1.1 }, durationInFrames: 46 });
  const seal = spring({ frame: frame - 74, fps, config: { damping: 13, mass: 0.6 }, durationInFrames: 20 });
  const caption = useEnter(96);
  const zoom = interpolate(frame, [0, 135], [1.02, 1], { easing: EASE_IN_OUT });

  return (
    <AbsoluteFill style={{ background: C.desk }}>
      <AbsoluteFill style={{ transform: `scale(${zoom})` }}>
        <Sheet
          width={1080}
          height={860}
          rotate={0.9}
          style={{
            left: 700,
            top: 110,
            opacity: sheet,
            transform: `rotate(0.9deg) translateX(${(1 - sheet) * 90}px)`,
          }}
        />
        <KeyLight x={72} y={26} intensity={0.5} size={78} />

        <div
          style={{
            position: "absolute",
            left: 830,
            top: 300,
            transform: `translateY(${(1 - env) * 150}px) rotateX(${(1 - env) * 22}deg) scale(${
              0.9 + env * 0.1
            })`,
            transformOrigin: "50% 100%",
            opacity: interpolate(env, [0, 0.35], [0, 1], clamp),
          }}
        >
          <Envelope width={620} seal={seal} flapOpen={0} />
        </div>

        <div style={{ position: "absolute", left: 130, top: 320, width: 560 }}>
          <div style={{ ...mono(18), marginBottom: 34, opacity: head.opacity }}>
            {`SAME SPENDING POWER`}
          </div>
          <div style={{ ...display(78), ...enterStyle(head) }}>Give it an</div>
          <div style={{ ...displayItalic(104), ...enterStyle(it) }}>envelope.</div>
          <div style={{ marginTop: 6 }}>
            <InkUnderline width={420} progress={underline} thickness={5} />
          </div>
        </div>

        <div
          style={{
            position: "absolute",
            left: 830,
            top: 742,
            width: 620,
            ...mono(17, C.ink3),
            ...enterStyle(caption),
          }}
        >
          $200 · TWO PAYEES · UNTIL TONIGHT
        </div>
      </AbsoluteFill>
      <Grain opacity={0.5} seed={2} />
      <Vignette strength={0.7} />
    </AbsoluteFill>
  );
};

/* ----------------------------------------------------------------- 3. SPLIT */
export const Split: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const parent = useEnter(4);
  const caption = useEnter(112);

  const kids = [
    { x: 620, y: 300, cap: "$120.00", note: "TRANSLATION", delay: 30 },
    { x: 960, y: 430, cap: "$50.00", note: "DESIGN", delay: 42 },
    { x: 1300, y: 300, cap: "$30.00", note: "REVIEW", delay: 54 },
  ];

  const map = interpolate(frame, [58, 96], [0, 1], { easing: EASE_OUT, ...clamp });
  const equation = useEnter(96);
  const pan = interpolate(frame, [0, 150], [0, -28], { easing: EASE_IN_OUT });

  return (
    <AbsoluteFill style={{ background: C.paper }}>
      <AbsoluteFill style={{ transform: `translateX(${pan}px)` }}>
        <Sheet width={1700} height={940} rotate={-0.35} style={{ left: 110, top: 70 }} ruled />
        <KeyLight x={30} y={22} intensity={0.45} size={80} />

        <div
          style={{
            position: "absolute",
            left: 190,
            top: 330,
            opacity: parent.opacity,
            transform: `translateX(${-40 + parent.progress * 40}px)`,
          }}
        >
          <Envelope width={300} />
        </div>
        <div
          style={{
            position: "absolute",
            left: 176,
            top: 258,
            ...mono(16, C.ink3),
            opacity: parent.opacity,
          }}
        >
          $200.00
        </div>

        {/* Threads of ink run from the parent envelope to each child. */}
        <svg width={1920} height={1080} style={{ position: "absolute", inset: 0 }}>
          {kids.map((k, i) => {
            const y0 = 438 + i * 4;
            const d = `M 492 ${y0} C 552 ${y0}, ${k.x - 70} ${k.y + 70}, ${k.x - 4} ${
              k.y + 70
            }`;
            return (
              <path
                key={k.note}
                d={d}
                fill="none"
                stroke={C.blue}
                strokeWidth={2.2}
                strokeLinecap="round"
                opacity={0.7}
                pathLength={1}
                strokeDasharray={1}
                strokeDashoffset={1 - map}
              />
            );
          })}
        </svg>

        {kids.map((k, i) => {
          const p = spring({
            frame: frame - k.delay,
            fps,
            config: { damping: 16, mass: 0.9 },
            durationInFrames: 32,
          });
          return (
            <div
              key={k.note}
              style={{
                position: "absolute",
                left: k.x,
                top: k.y,
                opacity: interpolate(p, [0, 0.4], [0, 1], clamp),
                transform: `translateY(${(1 - p) * 60}px) rotate(${-2 + i * 1.6}deg) scale(${
                  0.92 + p * 0.08
                })`,
              }}
            >
              <Envelope width={210} />
              <div style={{ marginTop: 18, ...mono(17, C.ink2) }}>{k.cap}</div>
              <div style={{ marginTop: 6, ...mono(12, C.ink3) }}>{k.note}</div>
            </div>
          );
        })}

        <div style={{ position: "absolute", left: 620, top: 690, ...display(74), ...enterStyle(equation) }}>
          <span style={{ fontFamily: F.mono, fontSize: 54, letterSpacing: "0.02em" }}>
            200&nbsp;=&nbsp;120&nbsp;+&nbsp;50&nbsp;+&nbsp;30
          </span>
        </div>

        <Caption style={{ position: "absolute", left: 620, top: 800, ...enterStyle(caption) }}>
          Split, never enlarged.
        </Caption>
      </AbsoluteFill>
      <Grain opacity={0.52} seed={3} />
      <Vignette strength={0.6} />
    </AbsoluteFill>
  );
};

/* ---------------------------------------------------------------- 4. REFUSE */
export const Refuse: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const slip = spring({ frame: frame - 6, fps, config: { damping: 17, mass: 1 }, durationInFrames: 34 });
  const rows = [
    { k: "PAYEE", v: "vendor-unknown", delay: 26 },
    { k: "AMOUNT", v: "$500.00", delay: 38 },
    { k: "ANCESTOR CAP", v: "$30.00", delay: 50 },
  ];
  const reason = useEnter(96);
  const caption = useEnter(118);
  const flash = interpolate(frame, [70, 74, 86], [0, 0.35, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  const shake = frame > 70 && frame < 82 ? Math.sin((frame - 70) * 2.6) * 4 : 0;

  return (
    <AbsoluteFill style={{ background: C.desk }}>
      <AbsoluteFill style={{ transform: `translate(${shake}px, ${shake * 0.5}px)` }}>
        <Sheet width={1200} height={900} rotate={0.4} style={{ left: 380, top: 80 }} />
        <KeyLight x={66} y={20} intensity={0.5} size={82} />

        <div style={{ position: "absolute", left: 100, top: 210, width: 300 }}>
          <div style={{ ...mono(17, C.ink3), marginBottom: 26 }}>{`A REQUEST ARRIVES`}</div>
          <div style={{ ...display(52) }}>“Pay this one too.”</div>
        </div>

        <div
          style={{
            position: "absolute",
            left: 500,
            top: 195,
            width: 940,
            height: 545,
            background: C.sheet,
            borderRadius: 3,
            boxShadow: "0 44px 70px -34px rgba(40,28,8,0.5)",
            transform: `translateX(${(1 - slip) * 220}px) rotate(${-1.2 + (1 - slip) * 2}deg)`,
            opacity: interpolate(slip, [0, 0.3], [0, 1], clamp),
            padding: "54px 62px",
            boxSizing: "border-box",
          }}
        >
          <div style={{ ...mono(15, C.ink3), letterSpacing: "0.2em" }}>PAYMENT REQUEST · #E-2047</div>
          <div style={{ height: 1, background: C.rule, margin: "30px 0 8px" }} />
          {rows.map((r, i) => {
            const p = interpolate(frame, [r.delay, r.delay + 16], [0, 1], { easing: EASE_OUT, ...clamp });
            return (
              <div key={r.k}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "baseline",
                    justifyContent: "space-between",
                    padding: "26px 0",
                    opacity: p,
                    transform: `translateY(${(1 - p) * 14}px)`,
                  }}
                >
                  <div style={{ ...mono(18, C.ink2) }}>{r.k}</div>
                  <div
                    style={{
                      fontFamily: i === 2 ? F.mono : F.serif,
                      fontSize: i === 2 ? 40 : 44,
                      fontWeight: 500,
                      color: i === 2 ? C.red : C.ink,
                      letterSpacing: i === 2 ? "0.04em" : "-0.02em",
                    }}
                  >
                    {r.v}
                  </div>
                </div>
                <div style={{ height: 1, background: C.rule, opacity: p }} />
              </div>
            );
          })}
        </div>

        <Stamp text="refused" press={frame - 74} size={104} rotate={-9} style={{ left: 556, top: 618 }} />

        <div style={{ position: "absolute", left: 500, top: 792, width: 940, ...mono(18, C.ink2), ...enterStyle(reason) }}>
          reason: amount exceeds the ancestor cap
        </div>

        <Caption style={{ position: "absolute", left: 110, top: 690, width: 340, ...enterStyle(caption) }}>
          Every refusal carries its reason.
        </Caption>
      </AbsoluteFill>
      <AbsoluteFill style={{ background: "#FFFFFF", opacity: flash }} />
      <Grain opacity={0.5} seed={4} />
      <Vignette strength={0.75} />
    </AbsoluteFill>
  );
};

/* ------------------------------------------------------------------ 5. PROOF */
export const Proof: React.FC = () => {
  const frame = useCurrentFrame();

  const rows = [
    { k: "OWNER SIGNATURE", v: "verified", delay: 24 },
    { k: "PAYPAL HOLD", v: "$200.00", delay: 38 },
    { k: "DELEGATION", v: "3 levels", delay: 52 },
    { k: "CAPTURE", v: "$30.00", delay: 66 },
    { k: "PAYOUT", v: "delivered", delay: 80 },
    { k: "RELEASED", v: "$170.00", delay: 94 },
  ];
  const head = useEnter(14);
  const caption = useEnter(108);
  const receipt = useEnter(6, 32);

  return (
    <AbsoluteFill style={{ background: C.paper }}>
      <Sheet width={1660} height={920} rotate={-0.3} style={{ left: 130, top: 80 }} />
      <KeyLight x={26} y={30} intensity={0.42} size={78} />

      <div
        style={{
          position: "absolute",
          left: 1020,
          top: 150,
          width: 620,
          height: 800,
          background: C.sheet,
          boxShadow: "0 50px 80px -40px rgba(40,28,8,0.55)",
          borderRadius: 2,
          transform: `rotate(${1.1}deg) translateY(${receipt.rise}px) scale(${receipt.scale})`,
          opacity: receipt.opacity,
          padding: "46px 44px",
          boxSizing: "border-box",
        }}
      >
        <div style={{ ...mono(14, C.ink3), letterSpacing: "0.22em" }}>RECEIPT · E-2041</div>
        <div style={{ ...display(46), marginTop: 12 }}>One payment,</div>
        <div style={{ ...displayItalic(46) }}>fully traced.</div>
        <div style={{ height: 1, background: C.rule2, margin: "26px 0 6px" }} />
        {rows.map((r) => {
          const p = interpolate(frame, [r.delay, r.delay + 14], [0, 1], { easing: EASE_OUT, ...clamp });
          return (
            <div key={r.k}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "21px 0",
                  opacity: p,
                  transform: `translateX(${(1 - p) * 16}px)`,
                }}
              >
                <div style={{ ...mono(13, C.ink2), letterSpacing: "0.12em" }}>{r.k}</div>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <div style={{ fontFamily: F.mono, fontSize: 21, color: C.ink }}>{r.v}</div>
                  <div
                    style={{
                      width: 22,
                      height: 22,
                      borderRadius: 999,
                      border: `1.5px solid ${C.green}`,
                      color: C.green,
                      fontSize: 14,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontFamily: F.sans,
                    }}
                  >
                    ✓
                  </div>
                </div>
              </div>
              <div style={{ height: 1, background: C.rule, opacity: 0.8 }} />
            </div>
          );
        })}

        <div
          style={{
            position: "absolute",
            left: 44,
            right: 44,
            bottom: 40,
            borderTop: `1px solid ${C.rule}`,
            paddingTop: 16,
            display: "flex",
            justifyContent: "space-between",
          }}
        >
          <div style={{ ...mono(11, C.ink3), letterSpacing: "0.18em" }}>PAYPAL SANDBOX</div>
          <div style={{ ...mono(11, C.ink3), letterSpacing: "0.18em" }}>TOTAL MATCHED</div>
        </div>
      </div>

      <div style={{ position: "absolute", left: 130, top: 250, width: 720 }}>
        <div style={{ ...mono(18, C.ink3), marginBottom: 30, opacity: head.opacity }}>
          THE PROOF GRAPH
        </div>
        <div style={{ ...display(84), ...enterStyle(head) }}>Every payment</div>
        <div style={{ ...display(84), ...enterStyle(head) }}>traces back to</div>
        <div style={{ ...displayItalic(84), ...enterStyle(head) }}>your signature.</div>
        <div style={{ marginTop: 40, ...mono(16, C.ink3), ...enterStyle(caption) }}>
          EVERY SIGNATURE CHECKED IN YOUR BROWSER
        </div>
        <div style={{ marginTop: 18, ...sans(26, C.ink2), ...enterStyle(caption) }}>
          Not because a server says so.
        </div>
      </div>

      <Grain opacity={0.5} seed={5} />
      <Vignette strength={0.55} />
    </AbsoluteFill>
  );
};

/* ------------------------------------------------------------------ 6. CLOSE */
export const Close: React.FC = () => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();

  const flap = interpolate(frame, [0, 34], [1, 0], { easing: EASE_IN_OUT });
  const envOut = interpolate(frame, [64, 100], [1, 0], { easing: EASE_IN_OUT, ...clamp });
  const envScale = interpolate(frame, [64, 100], [1, 0.82], { easing: EASE_IN_OUT, ...clamp });

  const mark = spring({ frame: frame - 96, fps, config: { damping: 24, mass: 1.1 }, durationInFrames: 44 });
  const markOpacity = interpolate(frame, [98, 124], [0, 1], clamp);
  const tracking = interpolate(frame, [96, 150], [0.06, -0.032], { easing: EASE_OUT, ...clamp });
  const tagline = useEnter(146);
  const url = useEnter(168);
  const urlInk = interpolate(frame, [176, 206], [0, 1], { easing: EASE_IN_OUT, ...clamp });

  return (
    <AbsoluteFill style={{ background: C.paper }}>
      <KeyLight x={50} y={34} intensity={0.5} size={90} />

      <AbsoluteFill
        style={{
          alignItems: "center",
          justifyContent: "center",
          opacity: envOut,
          transform: `translateY(${(1 - envOut) * -70}px) scale(${envScale})`,
        }}
      >
        <Envelope width={440} flapOpen={flap * 0.6} />
      </AbsoluteFill>

      <AbsoluteFill style={{ alignItems: "center", justifyContent: "center" }}>
        <div
          style={{
            ...display(184),
            letterSpacing: `${tracking}em`,
            opacity: markOpacity,
            transform: `translateY(${(1 - mark) * 46}px)`,
            filter: `blur(${(1 - mark) * 8}px)`,
          }}
        >
          Envelope
        </div>
      </AbsoluteFill>

      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 780,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 22,
        }}
      >
        <div style={{ ...sans(40, C.ink2), ...enterStyle(tagline) }}>
          Give your agent an envelope, not your wallet.
        </div>
        <div style={{ ...mono(17, C.ink3), ...enterStyle(url) }}>envelope-paypal.vercel.app</div>
        <InkUnderline width={300} progress={urlInk} thickness={3} />
      </div>

      <div style={{ position: "absolute", left: 0, right: 0, bottom: 54, textAlign: "center", ...mono(14, C.ink3, 400), opacity: url.opacity }}>
        RUNS ON THE PAYPAL SANDBOX · EVERY PAGE SAYS SO
      </div>

      <Grain opacity={0.44} seed={6} />
      <Vignette strength={0.6} />
    </AbsoluteFill>
  );
};
