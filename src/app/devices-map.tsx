import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Laptop, Lock, Monitor, MonitorSmartphone, Plus, Smartphone } from "lucide-react";
import { t } from "../i18n";
import { mapHeight, mapLinks, type LinkPath, type LinkTone, type MapNode, type MapNodeKind } from "./device-connections-model";


const ASSUMED_WIDTH = 640;

const percent = (fraction: number): number => Math.round(fraction * 1000) / 10;

export interface DevicesMapProps {
  deviceName: string;
  incoming: readonly MapNode[];
  computers: readonly MapNode[];
  selected: string | null;
  onSelect: (key: string) => void;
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
