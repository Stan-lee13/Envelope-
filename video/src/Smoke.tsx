import { AbsoluteFill, interpolate, useCurrentFrame } from "remotion";

export const Smoke = () => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, 30], [0, 1], {
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill
      style={{
        backgroundColor: "#07080b",
        color: "#f2efe6",
        fontFamily: "sans-serif",
        fontSize: 120,
        alignItems: "center",
        justifyContent: "center",
        opacity,
      }}
    >
      Envelope
    </AbsoluteFill>
  );
};
