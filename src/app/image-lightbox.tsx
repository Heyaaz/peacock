import { Maximize2, X, ZoomIn, ZoomOut } from "lucide-react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ImgHTMLAttributes,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n";
import {
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  keyZoom,
  stepZoom,
  toggleZoom,
  wheelZoom,
  zoomPercent,
  zoomedSize,
  type LightboxSize,
} from "./image-lightbox-zoom";

interface LightboxTarget {
  src: string;
  alt: string;
}

const LightboxContext = createContext<((target: LightboxTarget) => void) | null>(null);

export function LightboxProvider({
  resetKey,
  children,
}: {
  resetKey?: string;
  children?: ReactNode;
}) {
  const [shown, setShown] = useState<{ key: string | undefined; target: LightboxTarget } | null>(null);
  if (shown !== null && shown.key !== resetKey) setShown(null);
  const target = shown !== null && shown.key === resetKey ? shown.target : null;
  const open = useCallback((next: LightboxTarget) => setShown({ key: resetKey, target: next }), [resetKey]);
  return (
    <LightboxContext.Provider value={open}>
      {children}
      {target && typeof document !== "undefined"
        ? createPortal(
            <ImageLightbox src={target.src} alt={target.alt} onClose={() => setShown(null)} />,
            document.body,
          )
        : null}
    </LightboxContext.Provider>
  );
}

export function LightboxImage({
  src,
  alt,
  title,
  className,
}: Pick<ImgHTMLAttributes<HTMLImageElement>, "title" | "className"> & {
  src: string;
  alt: string;
}) {
  const provided = useContext(LightboxContext);
  const [ownOpen, setOwnOpen] = useState(false);
  const open = (): void => (provided ? provided({ src, alt }) : setOwnOpen(true));
  return (
    <>
      <img
        className={`${className ? `${className} ` : ""}lightbox-trigger`}
        src={src}
        alt={alt}
        title={title}
        role="button"
        tabIndex={0}
        aria-haspopup="dialog"
        aria-label={t`${alt} 크게 보기`}
        onClick={open}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          open();
        }}
      />
      {ownOpen && !provided && typeof document !== "undefined"
        ? createPortal(<ImageLightbox src={src} alt={alt} onClose={() => setOwnOpen(false)} />, document.body)
        : null}
    </>
  );
}

function stop(event: SyntheticEvent): void {
  event.stopPropagation();
}

const CONTAINED_EVENTS = {
  onMouseDown: stop,
  onPointerDown: stop,
  onDoubleClick: stop,
  onWheel: stop,
  onTouchStart: stop,
  onTouchMove: stop,
  onTouchEnd: stop,
  onKeyDown: stop,
};

export function ImageLightbox({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt: string;
  onClose: () => void;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(LIGHTBOX_MIN_ZOOM);
  const [natural, setNatural] = useState<LightboxSize>({ width: 0, height: 0 });
  const [stage, setStage] = useState<LightboxSize>({ width: 0, height: 0 });
  const [failed, setFailed] = useState(false);
  const [opener] = useState(() => (typeof document === "undefined" ? null : document.activeElement));

  useEffect(
    () => () => {
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    },
    [opener],
  );

  const measureStage = useCallback(() => {
    const element = stageRef.current;
    if (element) setStage({ width: element.clientWidth, height: element.clientHeight });
  }, []);
  useLayoutEffect(() => {
    measureStage();
    window.addEventListener("resize", measureStage);
    return () => window.removeEventListener("resize", measureStage);
  }, [measureStage]);

  useEffect(() => {
    function keydown(event: globalThis.KeyboardEvent): void {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key === "Tab") {
        const buttons = Array.from(
          rootRef.current?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? [],
        );
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        if (!first || !last) return;
        const active = document.activeElement;
        const inside = active instanceof Node && (rootRef.current?.contains(active) ?? false);
        if (!inside || (event.shiftKey && active === first) || (!event.shiftKey && active === last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (keyZoom(event.key, LIGHTBOX_MIN_ZOOM) === null) return;
      setZoom((current) => keyZoom(event.key, current) ?? current);
      event.preventDefault();
    }
    window.addEventListener("keydown", keydown, true);
    return () => window.removeEventListener("keydown", keydown, true);
  }, [onClose]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    function wheel(event: WheelEvent): void {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      setZoom((current) => wheelZoom(current, event.deltaY));
    }
    root.addEventListener("wheel", wheel, { passive: false });
    return () => root.removeEventListener("wheel", wheel);
  }, []);

  const size = zoom > LIGHTBOX_MIN_ZOOM ? zoomedSize(natural, stage, zoom) : null;

  return (
    <div
      ref={rootRef}
      className="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      {...CONTAINED_EVENTS}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget || event.target === stageRef.current) onClose();
      }}
    >
      <div ref={stageRef} className="image-lightbox__stage">
        {failed ? (
          <p className="image-lightbox__failed" role="note">
            {t("이미지를 불러오지 못했습니다.")}
          </p>
        ) : (
          <img
            className={`image-lightbox__image${zoom > LIGHTBOX_MIN_ZOOM ? " is-zoomed" : ""}`}
            src={src}
            alt={alt}
            draggable={false}
            style={size ? { width: size.width, height: size.height, maxWidth: "none", maxHeight: "none" } : undefined}
            onLoad={(event) => {
              const image = event.currentTarget;
              setNatural({ width: image.naturalWidth, height: image.naturalHeight });
              measureStage();
            }}
            onError={() => setFailed(true)}
            onDoubleClick={() => setZoom((current) => toggleZoom(current))}
          />
        )}
      </div>
      <div className="image-lightbox__toolbar" role="toolbar" aria-label={t("이미지 보기 도구")}>
        <button
          type="button"
          className="image-lightbox__button"
          aria-label={t("축소")}
          title={t("축소")}
          disabled={failed || zoom <= LIGHTBOX_MIN_ZOOM}
          onClick={() => setZoom((current) => stepZoom(current, -1))}
        >
          <ZoomOut size={16} />
        </button>
        <output className="image-lightbox__zoom">
          {zoom === LIGHTBOX_MIN_ZOOM ? t("맞춤") : zoomPercent(zoom)}
        </output>
        <button
          type="button"
          className="image-lightbox__button"
          aria-label={t("확대")}
          title={t("확대")}
          disabled={failed || zoom >= LIGHTBOX_MAX_ZOOM}
          onClick={() => setZoom((current) => stepZoom(current, 1))}
        >
          <ZoomIn size={16} />
        </button>
        <button
          type="button"
          className="image-lightbox__button"
          aria-label={t("화면에 맞추기")}
          title={t("화면에 맞추기")}
          disabled={failed || zoom === LIGHTBOX_MIN_ZOOM}
          onClick={() => setZoom(LIGHTBOX_MIN_ZOOM)}
        >
          <Maximize2 size={16} />
        </button>
        <button
          type="button"
          className="image-lightbox__button"
          aria-label={t("닫기")}
          title={t("닫기")}
          autoFocus
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
    </div>
  );
}
