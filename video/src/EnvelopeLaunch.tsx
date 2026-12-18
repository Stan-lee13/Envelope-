import React from "react";
import { AbsoluteFill, Series } from "remotion";
import { C } from "./film/theme";
import { Close, Hook, Proof, Refuse, Reveal, Split } from "./film/scenes";

/**
 * 34 seconds, 1920x1080, 30 fps.
 *
 * Hook → Reveal → Split → Refuse → Proof → Close, cut hard on the beat:
 * paper never cross-dissolves into paper.
 */
const SCENES = [
  { id: "hook", frames: 135, render: () => <Hook /> },
  { id: "reveal", frames: 135, render: () => <Reveal /> },
  { id: "split", frames: 150, render: () => <Split /> },
  { id: "refuse", frames: 150, render: () => <Refuse /> },
  { id: "proof", frames: 180, render: () => <Proof /> },
  { id: "close", frames: 270, render: () => <Close /> },
];

export const SCENE_FRAMES = SCENES.map((s) => s.frames);
export const TOTAL_FRAMES = SCENES.reduce((sum, s) => sum + s.frames, 0);

export const EnvelopeLaunch: React.FC = () => {
  return (
    <AbsoluteFill style={{ background: C.paper }}>
      <Series>
        {SCENES.map((scene) => (
          <Series.Sequence key={scene.id} durationInFrames={scene.frames} name={scene.id}>
            {scene.render()}
          </Series.Sequence>
        ))}
      </Series>
    </AbsoluteFill>
  );
};
