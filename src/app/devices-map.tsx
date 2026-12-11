import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Laptop, Lock, Monitor, MonitorSmartphone, Plus, Smartphone } from "lucide-react";
import { t } from "../i18n";
import { mapHeight, mapLinks, type LinkPath, type LinkTone, type MapNode, type MapNodeKind } from "./device-connections-model";

/**
 * The connection map of 기기 연결: this Mac in the middle, the devices that reach it on
 * the left, the other computers it reaches on the right, and one line per connection.
 *
 * A line says two things at a glance. Its stroke is the path: solid for a direct
 * Tailscale connection, dashed with a lock for one through the relay server (encrypted
 * end to end, so the server cannot read it). Its color is the state: green connected,
 * yellow connecting, red a problem, grey idle or off. A connected line carries moving
 * dots, which stop for reduced motion.
 *
 * The layout is computed rather than measured: every node has the same height, so each
 * line's ends follow from the node's index, and only the canvas width is read (to keep
 * the SVG's units in pixels, so dashes are not stretched). A narrow page stacks the
 * columns instead (a container query in App.css), and each node then shows its own
 * small line.
 */

/** The width assumed until the canvas is measured (and in markup rendered without a DOM). */
const ASSUMED_WIDTH = 640;

const percent = (fraction: number): number => Math.round(fraction * 1000) / 10;

export interface DevicesMapProps {
  deviceName: string;
  incoming: readonly MapNode[];
  computers: readonly MapNode[];
  /** The selected node's key, `"self"` for this Mac, or null. */
  selected: string | null;
  onSelect: (key: string) => void;
  /** An empty column's button: the add-device flow, opened at that kind of device. */
  onAdd: (kind: "phone" | "computer") => void;
}

export function DevicesMap({ deviceName, incoming, computers, selected, onSelect, onAdd }: DevicesMapProps) {
  const canvas = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(ASSUMED_WIDTH);

  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const measure = (): void => {
      if (element.clientWidth > 0) setWidth(element.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const height = mapHeight(Math.max(incoming.length, 1), Math.max(computers.length, 1));
  const links = mapLinks(incoming, computers, width, height);
  const incomingLabel = t("이 Mac에 접속하는 기기");
  const computersLabel = t("다른 컴퓨터");

  const column = (side: "incoming" | "computers", nodes: readonly MapNode[], label: string) => (
    <div className={`devices-map__col devices-map__col--${side}`} role="group" aria-label={label}>
      <span className="devices-map__col-label">{label}</span>
      {nodes.length === 0 ? (
        <div className="devices-map__empty">
          <span>{t("아직 없음")}</span>
          <button
            type="button"
            className="devices-map__add"
            data-add-device={side === "incoming" ? "phone" : "computer"}
            onClick={() => onAdd(side === "incoming" ? "phone" : "computer")}
          >
            <Plus size={12} aria-hidden="true" /> {t("기기 추가")}
          </button>
        </div>
      ) : (
        nodes.map((node) => (
          <button
            type="button"
            key={node.key}
            className={`devices-map__node devices-map__node--${node.tone}${selected === node.key ? " is-selected" : ""}`}
            aria-pressed={selected === node.key}
            data-node={node.key}
            onClick={() => onSelect(node.key)}
          >
            <NodeIcon kind={node.kind} />
            <span className="devices-map__node-text">
              <strong>{node.name}</strong>
              <small>{node.status}</small>
            </span>
            <LinkGlyph path={node.path} tone={node.tone} />
          </button>
        ))
      )}
    </div>
  );

  return (
    <div className="devices-map">
      <div className="devices-map__header" aria-hidden="true">
        <span>{incomingLabel}</span>
        <span />
        <span>{computersLabel}</span>
      </div>
      <div
        className="devices-map__canvas"
        ref={canvas}
        role="group"
        aria-label={t("연결 지도")}
        style={{ "--map-height": `${height}px` } as CSSProperties}
      >
        <svg
          className="devices-map__lines"
          width="100%"
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          {links.map((link) => (
            <g key={link.node.key} className={`devices-link devices-link--${link.node.path} devices-link--${link.node.tone}`}>
              <path className="devices-link__line" d={link.d} />
              {link.node.tone === "connected" && <path className="devices-link__flow" d={link.d} />}
            </g>
          ))}
        </svg>
        {links
          .filter((link) => link.node.path === "relay")
          .map((link) => (
            <span
              key={link.node.key}
              className={`devices-map__lock devices-link--${link.node.tone}`}
              style={{ left: `${percent(link.midX)}%`, top: `${link.midY}px` }}
              title={t("중계 서버 경유 · 내용은 암호화돼 서버도 못 봄")}
              aria-hidden="true"
            >
              <Lock size={9} />
            </span>
          ))}
        {column("incoming", incoming, incomingLabel)}
        <div className="devices-map__hub">
          <button
            type="button"
            className={`devices-map__self${selected === "self" ? " is-selected" : ""}`}
            aria-pressed={selected === "self"}
            data-node="self"
            onClick={() => onSelect("self")}
          >
            <Monitor size={18} aria-hidden="true" />
            <span className="devices-map__node-text">
              <strong>{t("이 Mac")}</strong>
              <small>{deviceName}</small>
            </span>
          </button>
        </div>
        {column("computers", computers, computersLabel)}
      </div>
      <MapLegend />
    </div>
  );
}

function NodeIcon({ kind }: { kind: MapNodeKind }) {
  if (kind === "phone") return <Smartphone size={15} aria-hidden="true" />;
  if (kind === "client") return <MonitorSmartphone size={15} aria-hidden="true" />;
  return <Laptop size={15} aria-hidden="true" />;
}

/** A node's own short line, for the stacked layout where the map's lines are not drawn. */
export function LinkGlyph({ path, tone, legend = false }: { path: LinkPath; tone: LinkTone; legend?: boolean }) {
  return (
    <span
      className={`devices-glyph devices-link--${path} devices-link--${tone}${legend ? " devices-glyph--legend" : ""}`}
      aria-hidden="true"
    >
      <svg width="26" height="10" viewBox="0 0 26 10">
        <path className="devices-link__line" d="M 1 5 L 25 5" />
      </svg>
      {path === "relay" && <Lock size={9} />}
    </span>
  );
}

/** What the strokes and colors mean, under the map. */
function MapLegend() {
  const tones: Array<[LinkTone, string]> = [
    ["connected", t("연결됨")],
    ["connecting", t("연결 중")],
    ["error", t("문제 있음")],
    ["idle", t("대기")],
  ];
  return (
    <div className="devices-map__legend">
      <span>
        <LinkGlyph path="direct" tone="idle" legend /> {t("직접 연결 · Tailscale(같은 계정 기기끼리 직접 잇는 앱)")}
      </span>
      <span>
        <LinkGlyph path="relay" tone="idle" legend /> {t("중계 서버 경유 (암호화)")}
      </span>
      {tones.map(([tone, label]) => (
        <span key={tone}>
          <i className={`devices-dot devices-dot--${tone}`} aria-hidden="true" /> {label}
        </span>
      ))}
    </div>
  );
}
