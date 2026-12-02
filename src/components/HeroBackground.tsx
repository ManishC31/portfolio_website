import { useEffect, useRef } from "react";
import { useMotionPaused } from "@/lib/motion-pref";

/*
 * The looping video behind the home page hero.
 *
 * The clip is rendered by scripts/generate-hero-video.mjs: soft white folds
 * ("silk") or drifting contour lines ("topo"), drawn in the site's greys and
 * looping without a seam. Swap VARIANT to change it; both encodings and the
 * poster for each live in public/hero/.
 *
 * Loading and playback are decided here rather than with autoplay/preload
 * attributes, so the video is only ever fetched by someone who will see it
 * move:
 *
 *   - The prerendered markup carries just the poster, which is the clip's
 *     exact first frame. preload="none" means nothing else is requested until
 *     play() is called, and when it is, the hand-off from poster to video is
 *     invisible.
 *   - It never plays for readers who prefer reduced motion or have Save-Data
 *     on; they keep the still frame and never download the clip.
 *   - It follows the "Pause animations" switch (WCAG 2.2.2: a loop longer
 *     than five seconds needs a way to stop it).
 *   - It stops while scrolled out of view or in a background tab, so it costs
 *     nothing once the reader has moved on.
 *
 * Purely decorative: hidden from assistive tech and from the pointer.
 */

const VARIANT: "silk" | "topo" = "silk";
const BASE = `/hero/hero-${VARIANT}`;

const HeroBackground = () => {
  const video = useRef<HTMLVideoElement>(null);
  const paused = useMotionPaused();

  useEffect(() => {
    const el = video.current;
    if (!el) return;

    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const saveData =
      (navigator as Navigator & { connection?: { saveData?: boolean } })
        .connection?.saveData === true;
    let inView = true;

    const sync = () => {
      const play =
        !paused &&
        !reduceMotion.matches &&
        !saveData &&
        inView &&
        document.visibilityState === "visible";

      if (play) {
        // React does not reliably reflect `muted` as an attribute, and
        // browsers only allow unprompted playback of a muted video.
        el.muted = true;
        // Rejected when the browser blocks playback (e.g. Low Power Mode on
        // iOS). The poster simply stays, which is the intended fallback.
        el.play().catch(() => {});
      } else {
        el.pause();
      }
    };

    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      sync();
    });
    observer.observe(el);
    reduceMotion.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    sync();

    return () => {
      observer.disconnect();
      reduceMotion.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [paused]);

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 -z-10 overflow-hidden [mask-image:linear-gradient(to_bottom,#000_0%,#000_55%,transparent_100%)]"
    >
      <video
        ref={video}
        className="size-full object-cover"
        poster={`${BASE}.webp`}
        muted
        loop
        playsInline
        preload="none"
        disablePictureInPicture
        disableRemotePlayback
        tabIndex={-1}
      >
        <source src={`${BASE}.webm`} type="video/webm" />
        <source src={`${BASE}.mp4`} type="video/mp4" />
      </video>

      {/* A soft white wash behind the copy. It keeps the grey lead and the
          availability line above 4.5:1 wherever a fold passes behind them,
          and lets the movement show most at the edges of the screen. On a
          phone the copy fills the width, so the wash does too. */}
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_100%_45%_at_50%_55%,rgba(255,255,255,0.8),rgba(255,255,255,0)_80%)] sm:bg-[radial-gradient(ellipse_52%_50%_at_50%_54%,rgba(255,255,255,0.78),rgba(255,255,255,0)_76%)]" />
    </div>
  );
};

export default HeroBackground;
