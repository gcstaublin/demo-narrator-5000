import { useMemo } from "react";
import {
  AbsoluteFill,
  Audio,
  Img,
  OffthreadVideo,
  Sequence,
  interpolate,
  staticFile,
  useCurrentFrame,
  useVideoConfig,
} from "remotion";
import { type Rect, planCamera } from "./camera";
import { scheduleCaption, splitCaption } from "./captions";
import { type CursorTarget, planCursor } from "./cursor";

// One demo's timing.json plus what prepare-assets.sh staged, passed in by
// scripts/render.sh via --props so that each demo renders from its own folder.
export type Timing = Record<string, any>;

const FPS = 30;

// Must match Root.tsx's CANVAS_WIDTH/CANVAS_HEIGHT — duplicated rather than
// shared, matching this repo's existing convention of duplicating small
// constants (e.g. FPS) across the two composition files.
const CANVAS_WIDTH = 1920;
const CANVAS_HEIGHT = 1080;

// capture.ts writes back the viewport it actually recorded at — this is a
// fallback only for timing.json files produced before that existed.
const FALLBACK_WIDTH = 1440;
const FALLBACK_HEIGHT = 900;

/**
 * This composition does NOT recreate any UI. The foreground is the actual
 * Playwright recording of the real app (raw-capture.webm, converted to
 * mp4 and staged in the demo's public folder before rendering — see
 * scripts/prepare-assets.sh), scaled and padded within a fixed
 * 1920x1080 canvas so it reads as a produced demo rather than a raw screen
 * recording. Remotion's job here is purely compositing: real footage +
 * background frame + voiceover + music + captions + intro/outro title cards.
 */
export const DemoComposite: React.FC<Timing> = (timing) => {
  const { durationInFrames } = useVideoConfig();

  const contentWidth = timing.viewport?.width ?? FALLBACK_WIDTH;
  const contentHeight = timing.viewport?.height ?? FALLBACK_HEIGHT;
  // Resolved from the step list's meta by scripts/look.ts.
  const { padding, cornerRadius, shadow, background } = timing;
  const lightBackground = timing.lightBackground ?? false;
  const backgroundImageStaged = timing.backgroundImageStaged ?? false;
  if (!backgroundImageStaged && background && !CSS.supports("background", background)) {
    throw new Error(`meta.background "${background}" isn't a named background, a CSS colour or gradient, or a file that exists.`);
  }
  // Resolved once by tts.ts into timing.json from meta.captions (default
  // false) — see README.md's meta table and CLAUDE.md's demo Q&A checklist.
  const showCaptions = timing.captions ?? false;

  // Each card is independently opt-in — see tts.ts's resolution of
  // meta.introTitle/outroTitle into these fields. introFrames/outroFrames
  // are 0 (and the card doesn't render) when its title wasn't set.
  const introTitle = timing.introTitle as string | undefined;
  const introSubtitle = timing.introSubtitle as string | undefined;
  const introFrames = Math.round((timing.introDurationSec ?? 0) * FPS);
  const outroTitle = timing.outroTitle as string | undefined;
  const outroSubtitle = timing.outroSubtitle as string | undefined;
  const outroFrames = Math.round((timing.outroDurationSec ?? 0) * FPS);
  const logoStaged = timing.logoStaged ?? false;
  const mainContentFrames = Math.max(
    0,
    durationInFrames - introFrames - outroFrames
  );

  // capture.ts records when each step really started (actualStartSec) and
  // when its target was acted on (cursorSec). The planned startSec is only a
  // fallback, for timing.json files captured before those fields existed.
  const narratedSteps = (timing.steps ?? [])
    .filter((s: any) => s.narration)
    .map((s: any) => ({ ...s, from: Math.round((s.actualStartSec ?? s.startSec) * FPS) }));

  // Playwright's clicks/fills never move a visible pointer, so capture.ts
  // records where each click/fill target sat (viewport coordinates) into
  // its timing entry — see the matching capture note there. Steps with no
  // recorded target (goto, wait, scroll) are skipped; the cursor simply
  // holds its last position across them.
  const cursorTargets: CursorTarget[] = (timing.steps ?? [])
    .filter((s: any) => typeof s.cursorX === "number" && typeof s.cursorY === "number")
    .map((s: any) => ({
      startSec: s.cursorSec ?? s.actualStartSec ?? s.startSec,
      x: s.cursorX,
      y: s.cursorY,
      isClick: s.cursorAction === "click",
    }));

  const availableWidth = CANVAS_WIDTH - padding * 2;
  const availableHeight = CANVAS_HEIGHT - padding * 2;
  const scale = Math.min(
    availableWidth / contentWidth,
    availableHeight / contentHeight
  );
  const scaledWidth = contentWidth * scale;
  const scaledHeight = contentHeight * scale;
  const left = (CANVAS_WIDTH - scaledWidth) / 2;
  const top = (CANVAS_HEIGHT - scaledHeight) / 2;

  // Which part of the page is in view; all of it unless meta.zoom is on.
  const zoomed = (timing.zoom ?? 1) > 1;
  const camera = useMemo(
    () =>
      planCamera(
        timing.steps ?? [],
        timing.zoom ?? 1,
        { width: contentWidth, height: contentHeight },
        mainContentFrames / FPS
      ),
    [timing.steps, timing.zoom, contentWidth, contentHeight, mainContentFrames]
  );

  return (
    <AbsoluteFill>
      {/* Spans the full video (intro + demo + outro), not just the
          main-content window, so the frame reads as one continuous piece
          rather than the background changing when the title cards appear. */}
      {backgroundImageStaged ? (
        <Img
          src={staticFile("background.png")}
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      ) : (
        <AbsoluteFill style={{ background }} />
      )}

      {/* Also spans the full video, unlike narration, so it doesn't cut in
          abruptly right as the demo footage starts. */}
      <Audio src={staticFile("music-track.mp3")} volume={timing.musicGain ?? 0} loop />

      {introTitle && (
        <Sequence from={0} durationInFrames={introFrames} name="intro-card">
          <TitleCard
            title={introTitle}
            subtitle={introSubtitle}
            logoStaged={logoStaged}
            lightBackground={lightBackground}
          />
        </Sequence>
      )}

      <Sequence
        from={introFrames}
        durationInFrames={mainContentFrames}
        name="main-content"
      >
        <div
          style={{
            position: "absolute",
            left,
            top,
            width: scaledWidth,
            height: scaledHeight,
            borderRadius: cornerRadius,
            overflow: "hidden",
            boxShadow: shadow ? `0 40px 80px rgba(0, 0, 0, ${lightBackground ? 0.2 : 0.45})` : undefined,
          }}
        >
          {/* Not <Video>: that seeks a real <video> element, and Chrome can
              report a seek as done while still painting the previous picture,
              which put stale frames in the finished video. This one extracts
              each frame with FFmpeg instead. */}
          <Footage camera={camera} scale={scale} pageWidth={contentWidth} />
        </div>

        {narratedSteps
          .filter((s: any) => s.audioFile)
          .map((s: any) => (
            <Sequence key={s.id} from={s.from} name={`narration-${s.id}`}>
              <Audio src={staticFile(`narration/${s.audioFile.split("/").pop()}`)} />
            </Sequence>
          ))}

        {/* Zooming can take the cursor's target out of view, so then it's cut
            off at the footage's edge like the page itself. */}
        <AbsoluteFill
          style={{
            clipPath: zoomed
              ? `inset(${top}px ${left}px ${top}px ${left}px round ${cornerRadius}px)`
              : undefined,
          }}
        >
          <CursorOverlay
            targets={cursorTargets}
            camera={camera}
            pageWidth={contentWidth}
            pageHeight={contentHeight}
            scale={scale}
            left={left}
            top={top}
          />
        </AbsoluteFill>

        {showCaptions &&
          narratedSteps.map((s: any) => (
            <Sequence
              key={s.id}
              from={s.from}
              durationInFrames={Math.round(s.durationSec * FPS) + CAPTION_HOLD_FRAMES}
              name={`caption-${s.id}`}
            >
              <Caption
                text={s.narration}
                narrationFrames={Math.round(s.durationSec * FPS)}
                spaceBelowFootage={CANVAS_HEIGHT - top - scaledHeight}
              />
            </Sequence>
          ))}
      </Sequence>

      {outroTitle && (
        <Sequence
          from={durationInFrames - outroFrames}
          durationInFrames={outroFrames}
          name="outro-card"
        >
          <TitleCard
            title={outroTitle}
            subtitle={outroSubtitle}
            logoStaged={logoStaged}
            lightBackground={lightBackground}
          />
        </Sequence>
      )}
    </AbsoluteFill>
  );
};

type Camera = (sec: number) => Rect;

// The recording, enlarged and moved so that the camera's view fills the frame.
const Footage: React.FC<{ camera: Camera; scale: number; pageWidth: number }> = ({
  camera,
  scale,
  pageWidth,
}) => {
  const view = camera(useCurrentFrame() / FPS);
  const zoom = pageWidth / view.width;
  return (
    <OffthreadVideo
      src={staticFile("raw-capture.mp4")}
      style={{
        width: "100%",
        height: "100%",
        transformOrigin: "0 0",
        transform:
          zoom === 1
            ? undefined
            : `translate(${-view.x * scale * zoom}px, ${-view.y * scale * zoom}px) scale(${zoom})`,
      }}
    />
  );
};

// Fade-in + slight scale-up on entrance, then hold — the same title/subtitle
// layout is reused for both the intro and outro card, just with different
// copy (meta.introTitle/introSubtitle vs outroTitle/outroSubtitle).
const FADE_IN_FRAMES = 20;

const TitleCard: React.FC<{
  title: string;
  subtitle?: string;
  logoStaged: boolean;
  lightBackground: boolean;
}> = ({ title, subtitle, logoStaged, lightBackground }) => {
  const frame = useCurrentFrame();
  const textColor = lightBackground ? "20, 21, 26" : "245, 245, 243";
  const opacity = interpolate(frame, [0, FADE_IN_FRAMES], [0, 1], {
    extrapolateRight: "clamp",
  });
  const scale = interpolate(frame, [0, FADE_IN_FRAMES], [0.92, 1], {
    extrapolateRight: "clamp",
  });

  return (
    <AbsoluteFill
      style={{
        alignItems: "center",
        justifyContent: "center",
        opacity,
        transform: `scale(${scale})`,
      }}
    >
      {logoStaged && (
        <div
          style={{
            width: 100,
            height: 100,
            borderRadius: "50%",
            overflow: "hidden",
            marginBottom: 28,
            border: `2px solid rgba(${textColor}, 0.35)`,
            boxShadow: "0 8px 24px rgba(0, 0, 0, 0.35)",
          }}
        >
          <Img
            src={staticFile("logo.png")}
            style={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
        </div>
      )}
      <div
        style={{
          color: `rgb(${textColor})`,
          fontFamily: "'Inter', 'Helvetica Neue', sans-serif",
          fontSize: 56,
          fontWeight: 700,
          textAlign: "center",
          maxWidth: "80%",
        }}
      >
        {title}
      </div>
      {subtitle && (
        <div
          style={{
            color: `rgba(${textColor}, 0.7)`,
            fontFamily: "'Inter', 'Helvetica Neue', sans-serif",
            fontSize: 26,
            fontWeight: 400,
            textAlign: "center",
            maxWidth: "70%",
            marginTop: 14,
          }}
        >
          {subtitle}
        </div>
      )}
    </AbsoluteFill>
  );
};

// How long a click's ripple takes to expand and fade, tuned by feel.
const CLICK_RIPPLE_SEC = 0.65;

const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
// Draws a synthetic pointer that eases between each real click/fill target
// (in the gap before the next action fires) and holds through the action's
// narration window, with a small ripple on clicks — since Playwright's
// automated actions never move a visible cursor of their own, this is
// wholly synthesized from the target points capture.ts records. cursor.ts
// decides where it is when.
const CursorOverlay: React.FC<{
  targets: CursorTarget[];
  camera: Camera;
  pageWidth: number;
  pageHeight: number;
  scale: number;
  left: number;
  top: number;
}> = ({ targets, camera, pageWidth, pageHeight, scale, left, top }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const t = frame / fps;

  const cursorAt = useMemo(
    () => planCursor(targets, camera, { width: pageWidth, height: pageHeight }),
    [targets, camera, pageWidth, pageHeight]
  );
  const cursor = cursorAt(t);
  if (!cursor) return null;
  const { x, y, opacity, used } = cursor;

  const sinceClick = used?.isClick ? t - used.startSec : Infinity;
  const showRipple = sinceClick < CLICK_RIPPLE_SEC;
  // Second ring trails the first slightly, so the pulse reads as an
  // outward-radiating beacon rather than one flat expanding circle.
  const RING_2_DELAY_SEC = 0.12;
  const ring1Progress = showRipple ? sinceClick / CLICK_RIPPLE_SEC : 0;
  const ring2Progress = showRipple
    ? Math.max(0, sinceClick - RING_2_DELAY_SEC) / (CLICK_RIPPLE_SEC - RING_2_DELAY_SEC)
    : 0;
  const coreProgress = showRipple ? Math.min(1, sinceClick / (CLICK_RIPPLE_SEC * 0.4)) : 0;

  // The pointer itself stays the same size, however far the page is enlarged.
  const view = camera(t);
  const zoom = pageWidth / view.width;
  const screenX = left + (x - view.x) * scale * zoom;
  const screenY = top + (y - view.y) * scale * zoom;

  // Warm accent so the beacon reads clearly against both light and dark
  // captured UIs, distinct from the cursor's own neutral white/black.
  const BEACON_COLOR = "255, 196, 77";

  return (
    <AbsoluteFill style={{ pointerEvents: "none", opacity }}>
      {showRipple && (
        <>
          <div
            style={{
              position: "absolute",
              left: screenX,
              top: screenY,
              width: 64,
              height: 64,
              marginLeft: -32,
              marginTop: -32,
              borderRadius: "50%",
              border: `2.5px solid rgba(${BEACON_COLOR}, 0.9)`,
              transform: `scale(${lerp(0.15, 1, ring1Progress)})`,
              opacity: lerp(0.9, 0, ring1Progress),
            }}
          />
          {ring2Progress > 0 && (
            <div
              style={{
                position: "absolute",
                left: screenX,
                top: screenY,
                width: 64,
                height: 64,
                marginLeft: -32,
                marginTop: -32,
                borderRadius: "50%",
                border: `2px solid rgba(${BEACON_COLOR}, 0.7)`,
                transform: `scale(${lerp(0.15, 1, Math.min(1, ring2Progress))})`,
                opacity: lerp(0.75, 0, Math.min(1, ring2Progress)),
              }}
            />
          )}
          <div
            style={{
              position: "absolute",
              left: screenX,
              top: screenY,
              width: 20,
              height: 20,
              marginLeft: -10,
              marginTop: -10,
              borderRadius: "50%",
              background: `rgba(${BEACON_COLOR}, 0.95)`,
              boxShadow: `0 0 18px 5px rgba(${BEACON_COLOR}, 0.55)`,
              transform: `scale(${lerp(0.4, 1.1, coreProgress)})`,
              opacity: lerp(1, 0, coreProgress),
            }}
          />
        </>
      )}
      {/* A hand-tuned arrow silhouette (tip at the icon's 4,4) — the classic
          lean/taper of a real OS pointer, not a symmetric dagger shape. */}
      <svg
        width={24}
        height={24}
        viewBox="0 0 24 24"
        style={{
          position: "absolute",
          left: screenX - 4,
          top: screenY - 4,
          filter: "drop-shadow(0 2px 3px rgba(0, 0, 0, 0.5))",
        }}
      >
        <path
          d="M4 4 L11.07 21 L13.58 13.61 L21 11.07 Z"
          fill="#F5F5F3"
          stroke="#111"
          strokeWidth="1.3"
          strokeLinejoin="round"
        />
      </svg>
    </AbsoluteFill>
  );
};

const CAPTION_FONT = "'Inter', 'Helvetica Neue', sans-serif";
const CAPTION_FONT_SIZE = 28;
const CAPTION_FONT_WEIGHT = 500;
const CAPTION_MAX_TEXT_WIDTH = 1200;
const CAPTION_HEIGHT = 60;
// How long a caption stays up after its narration ends.
const CAPTION_HOLD_FRAMES = Math.round(0.4 * FPS);
// Kept clear below the caption when the margin is too small to hold it.
const CAPTION_MIN_BOTTOM = 12;

function measureCaption(text: string): number {
  const context = document.createElement("canvas").getContext("2d")!;
  context.font = `${CAPTION_FONT_WEIGHT} ${CAPTION_FONT_SIZE}px ${CAPTION_FONT}`;
  return context.measureText(text).width;
}

// Shows narration one line at a time in the margin below the footage, so it
// never hides what it describes. With a margin smaller than the caption (e.g.
// the full-bleed preset) that single line has to overlap the footage's edge.
const Caption: React.FC<{
  text: string;
  narrationFrames: number;
  spaceBelowFootage: number;
}> = ({ text, narrationFrames, spaceBelowFootage }) => {
  const lines = useMemo(
    () => splitCaption(text, CAPTION_MAX_TEXT_WIDTH, measureCaption),
    [text]
  );
  return (
    <>
      {scheduleCaption(lines, narrationFrames, CAPTION_HOLD_FRAMES).map((line, i) => (
        <Sequence key={i} from={line.from} durationInFrames={line.durationInFrames}>
          <div
            style={{
              position: "absolute",
              bottom: Math.max(CAPTION_MIN_BOTTOM, (spaceBelowFootage - CAPTION_HEIGHT) / 2),
              left: "50%",
              transform: "translateX(-50%)",
              height: CAPTION_HEIGHT,
              padding: "0 28px",
              borderRadius: 10,
              background: "rgba(11, 12, 14, 0.78)",
              color: "#F5F5F3",
              fontFamily: CAPTION_FONT,
              fontSize: CAPTION_FONT_SIZE,
              fontWeight: CAPTION_FONT_WEIGHT,
              lineHeight: `${CAPTION_HEIGHT}px`,
              whiteSpace: "nowrap",
            }}
          >
            {line.text}
          </div>
        </Sequence>
      ))}
    </>
  );
};
