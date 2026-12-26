import { type CalculateMetadataFunction, Composition } from "remotion";
import { DemoComposite, type Timing } from "./Composition";
import { videoDurationSec } from "./duration";

const FPS = 30;

const calculateMetadata: CalculateMetadataFunction<Timing> = ({ props }) => ({
  durationInFrames: Math.ceil(videoDurationSec(props) * FPS),
});

// Must match Composition.tsx's CANVAS_WIDTH/CANVAS_HEIGHT — duplicated
// rather than shared, matching this repo's existing convention of
// duplicating small constants (e.g. FPS) across the two composition files.
// The output canvas is fixed regardless of the captured viewport;
// Composition.tsx scales the real footage to fit inside it with padding.
const CANVAS_WIDTH = 1920;
const CANVAS_HEIGHT = 1080;

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="DemoVideo"
      component={DemoComposite}
      defaultProps={{}}
      calculateMetadata={calculateMetadata}
      fps={FPS}
      width={CANVAS_WIDTH}
      height={CANVAS_HEIGHT}
    />
  );
};
