import { Composition } from "remotion";
import { EnvelopeLaunch, TOTAL_FRAMES } from "./EnvelopeLaunch";
import { Smoke } from "./Smoke";

export const RemotionRoot = () => {
  return (
    <>
      <Composition
        id="EnvelopeLaunch"
        component={EnvelopeLaunch}
        durationInFrames={TOTAL_FRAMES}
        fps={30}
        width={1920}
        height={1080}
      />
      <Composition
        id="Smoke"
        component={Smoke}
        durationInFrames={60}
        fps={30}
        width={1920}
        height={1080}
      />
    </>
  );
};
